/** Read-only recovery of remote session titles from DSH's on-disk projection cache. The Host never trusts a title
 * as markup: it returns plain strings, and only for valid session ids the caller named. */
import type { RemoteLayout } from './layout.js'
import type { SshPort } from './ssh-port.js'
import { shellQuote } from './util.js'

/** One SSH exec carries at most this many ids: reading hundreds of ~400 KB cache files stays bounded. */
export const SESSION_TITLES_BATCH_SIZE = 200
/** Reading a page of cache files can take a few seconds on a busy remote; never block a request indefinitely. */
export const SESSION_TITLES_TIMEOUT_MS = 20_000
/** A batch's answer is a JSON object of short strings; 512 KiB leaves ample room without buffering file bodies. */
export const SESSION_TITLES_MAX_BYTES = 512_000
/** How long a read answer (including a missing title) is remembered, so repeated polls avoid re-reading files. */
export const SESSION_TITLE_CACHE_TTL_MS = 30_000
const SESSION_TITLE_CACHE_MAX_ENTRIES = 4_000
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

export type SessionTitles = Record<string, string>

/** Whether a session id is safe as one cache file name and never a path traversal or shell fragment. */
export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value) && !value.includes('..')
}

/** Keep only unique, syntactically valid ids and cap one request at a single read batch. */
export function normalizeSessionTitleIds(input: unknown, limit = SESSION_TITLES_BATCH_SIZE): string[] {
  if (!Array.isArray(input) || !(limit > 0)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const raw of input) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!isValidSessionId(id) || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= limit) break
  }
  return ids
}

/** Build the fixed, read-only Python reader for one batch of ids; the home path and ids are shell-quoted/JSON-encoded. */
export function buildSessionTitlesScript(layout: RemoteLayout, sessionIds: readonly string[]): string {
  const ids = normalizeSessionTitleIds(sessionIds)
  return [
    'set -u',
    `DSH_HOME=${shellQuote(layout.dshHome)}`,
    'export DSH_HOME',
    `SESSION_TITLE_IDS=${shellQuote(JSON.stringify(ids))}`,
    'export SESSION_TITLE_IDS',
    `python3 - <<'PY'`,
    'import json, os',
    'try:',
    '    ids = json.loads(os.environ.get("SESSION_TITLE_IDS", "[]"))',
    '    if not isinstance(ids, list): ids = []',
    '    base = os.path.join(os.environ.get("DSH_HOME", ""), "storages", "session_projcache", "sessions")',
    '    out = {}',
    '    for sid in ids:',
    '        if not isinstance(sid, str): continue',
    '        try:',
    '            with open(os.path.join(base, sid + ".json"), "r", encoding="utf-8") as fh:',
    '                data = json.load(fh)',
    '            record = data.get("record") if isinstance(data, dict) else None',
    '            rows = record.get("rows") if isinstance(record, dict) else None',
    '            title = rows.get("title") if isinstance(rows, dict) else None',
    '            value = title.get("val") if isinstance(title, dict) else None',
    '            if isinstance(value, str) and value.strip():',
    '                out[sid] = value.strip()',
    '        except Exception:',
    '            continue',
    '    print(json.dumps(out, ensure_ascii=False, separators=(",", ":")))',
    'except Exception:',
    '    print("{}")',
    'PY',
  ].join('\n')
}

/** Accept only a JSON map of ids the batch asked for to non-blank string titles; anything else is ignored. */
export function parseSessionTitlesOutput(stdout: unknown, requestedIds?: readonly string[]): SessionTitles {
  let parsed: unknown
  try {
    parsed = JSON.parse(String(stdout ?? '').trim() || '{}')
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const allowed = Array.isArray(requestedIds)
    ? new Set(normalizeSessionTitleIds(requestedIds, Number.MAX_SAFE_INTEGER))
    : null
  const titles: SessionTitles = {}
  for (const [id, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isValidSessionId(id) || (allowed !== null && !allowed.has(id))) continue
    if (typeof raw !== 'string') continue
    const title = raw.trim()
    if (title === '') continue
    titles[id] = title
  }
  return titles
}

/** A short-lived per-service memory of read answers: a title, or `null` when that id had none. */
export class SessionTitleCache {
  private readonly entries = new Map<string, { title: string | null; at: number }>()
  constructor(
    private readonly ttlMs = SESSION_TITLE_CACHE_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}
  get(id: string): string | null | undefined {
    const entry = this.entries.get(id)
    if (entry === undefined) return undefined
    if (this.now() - entry.at >= this.ttlMs) {
      this.entries.delete(id)
      return undefined
    }
    return entry.title
  }
  set(id: string, title: string | null): void {
    if (this.entries.size >= SESSION_TITLE_CACHE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(id, { title, at: this.now() })
  }
}

export interface ReadSessionTitlesOptions {
  cache?: SessionTitleCache
  timeoutMs?: number
  maxBytes?: number
}

/** Read titles for up to a batch of valid ids through the existing SSH exec; failures and missing files yield no entry. */
export async function readSessionTitles(
  ssh: Pick<SshPort, 'exec'>,
  layout: RemoteLayout,
  sessionIds: unknown,
  options: ReadSessionTitlesOptions = {},
): Promise<SessionTitles> {
  // Direct callers may pass more than one batch: keep every valid id here and split into bounded SSH execs below.
  const ids = normalizeSessionTitleIds(sessionIds, Number.MAX_SAFE_INTEGER)
  const titles: SessionTitles = {}
  const pending: string[] = []
  for (const id of ids) {
    const cached = options.cache?.get(id)
    if (cached !== undefined) {
      if (cached !== null) titles[id] = cached
      continue
    }
    pending.push(id)
  }
  for (let offset = 0; offset < pending.length; offset += SESSION_TITLES_BATCH_SIZE) {
    const batch = pending.slice(offset, offset + SESSION_TITLES_BATCH_SIZE)
    let stdout = ''
    try {
      const result = await ssh.exec(buildSessionTitlesScript(layout, batch), {
        timeoutMs: options.timeoutMs ?? SESSION_TITLES_TIMEOUT_MS,
        maxBytes: options.maxBytes ?? SESSION_TITLES_MAX_BYTES,
      })
      if (!result || result.code !== 0) continue
      stdout = String(result.stdout ?? '')
    } catch {
      continue
    }
    const found = parseSessionTitlesOutput(stdout, batch)
    for (const id of batch) {
      const title = Object.hasOwn(found, id) ? found[id] : null
      options.cache?.set(id, title)
      if (title !== null) titles[id] = title
    }
  }
  return titles
}

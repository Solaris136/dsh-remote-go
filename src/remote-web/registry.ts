/** The run registry: one atomic JSON record per remote DSH instance under `run/instances/<pid>.json`, plus the
 * tolerant parser, legacy `run/web.json` reader and migration helper. Every field is untrusted and each consumer
 * narrows the one it reads. A new launch writes only its own pid file, so a still-live old record is never clobbered
 * (issue #106). */
import { DEFAULT_REMOTE_PROFILE } from '../constants.js'
import { errors } from '../errors.js'
import { instanceRegistryFile, type RemoteLayout } from '../layout.js'
import type { SshPort } from '../ssh-port.js'
import { isPid, messageOf, nowIso, shellQuote } from '../util.js'
import { normalizeVersion } from '../version.js'

export const LAUNCH_MARKER = 'browser-carrier-v1'

export interface RunRegistryRecord {
  pid?: unknown
  port?: unknown
  /** The launch token of the instance this record names, when the writer knew it (`browser-carrier-v1`). */
  token?: unknown
  startedAt?: unknown
  /** Kernel `/proc/<pid>/stat` start ticks when the writer captured it; detects a reused pid later. */
  startTime?: unknown
  profile?: unknown
  version?: unknown
  dshHome?: unknown
  launch?: unknown
  origin?: unknown
}

export interface PersistedRunRegistry {
  pid: number
  port: number
  token: string
  startedAt: string
  startTime?: string
  profile: string
  version: string
  dshHome: string
  launch: string
  origin: 'launch' | 'reattach'
}

export interface RunRegistryInput extends Partial<PersistedRunRegistry> {}

function recoveredRecord(raw: string): RunRegistryRecord | null {
  const field = (name: string): string | null =>
    new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(raw)?.[1] ?? null
  const number = (name: string): number => Number(new RegExp(`"${name}"\\s*:\\s*(\\d+)\\s*[,}]`).exec(raw)?.[1] ?? 0)
  const pid = number('pid')
  if (!isPid(pid)) return null
  const port = number('port')
  return {
    pid,
    port: isPid(port) ? port : 0,
    token: field('token'),
    startedAt: field('startedAt'),
    startTime: field('startTime'),
    profile: field('profile'),
    version: field('version'),
    dshHome: field('dshHome'),
    launch: field('launch'),
    origin: field('origin'),
  }
}

/** Every record a text carries: a single object, an array of objects, or recovered objects from a truncated array. */
export function parseRunRegistryList(text: unknown): RunRegistryRecord[] {
  const raw = String(text ?? '').trim()
  if (raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.filter(isPlainObjectValue)
    if (isPlainObjectValue(parsed)) return [parsed]
    return []
  } catch {
    // swallow-ok: fall through to the field-by-field recovery below
  }
  const records: RunRegistryRecord[] = []
  const whole = raw.match(/\{[^{}]*\}/g) ?? []
  for (const chunk of whole) {
    const recovered = recoveredRecord(chunk)
    if (recovered !== null) records.push(recovered)
  }
  if (records.length > 0) return records
  const recovered = recoveredRecord(raw)
  return recovered === null ? [] : [recovered]
}

export function parseRunRegistry(text: unknown): RunRegistryRecord | null {
  return parseRunRegistryList(text)[0] ?? null
}

export function isPlainObjectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Read every record from `run/instances/*.json` and the legacy `run/web.json`; legacy only fills a pid not already present. */
export function buildRegistryReadCommand(layout: RemoteLayout): string {
  // The legacy `cat` stays the first line so older test doubles and the migration path both keep one readable file.
  return `cat ${shellQuote(layout.runFile)} 2>/dev/null || true
printf '\\n@@INSTANCES\\n'
for F in ${shellQuote(layout.instancesDir)}/*.json; do
  [ -f "$F" ] || continue
  printf '@@RUN:%s\\n' "$F"
  cat "$F" 2>/dev/null || true
  printf '\\n@@END\\n'
done`
}

export function parseRegistryBundle(stdout: unknown): RunRegistryRecord[] {
  const text = String(stdout ?? '').replace(/\r\n/g, '\n')
  if (!text.includes('@@INSTANCES') && !text.includes('@@RUN:') && !text.includes('@@LEGACY')) {
    return parseRunRegistryList(text)
  }
  const records: RunRegistryRecord[] = []
  const legacy: RunRegistryRecord[] = []
  let target: RunRegistryRecord[] | null = legacy
  let body: string[] = []
  const flush = (): void => {
    if (target !== null) target.push(...parseRunRegistryList(body.join('\n')))
    target = null
    body = []
  }
  for (const line of text.split('\n')) {
    if (line === '@@INSTANCES' || line === '@@LEGACY') {
      flush()
      target = legacy
      continue
    }
    if (line.startsWith('@@RUN:')) {
      flush()
      target = records
      continue
    }
    if (line === '@@END') {
      flush()
      continue
    }
    if (target !== null) body.push(line)
  }
  flush()
  const seen = new Set(records.map((record) => Number(record.pid)).filter((pid) => isPid(pid)))
  for (const record of legacy) {
    const pid = Number(record.pid)
    if (isPid(pid) && seen.has(pid)) continue
    records.push(record)
  }
  return records
}

function startedMilliseconds(record: RunRegistryRecord): number {
  const parsed = Date.parse(String(record.startedAt ?? ''))
  return Number.isFinite(parsed) ? parsed : 0
}

/** Newest first: the latest started record is the instance a fresh connection should look at first. */
export function sortRunRegistryRecords(records: RunRegistryRecord[]): RunRegistryRecord[] {
  return records.slice().sort((left, right) => {
    const byTime = startedMilliseconds(right) - startedMilliseconds(left)
    if (byTime !== 0) return byTime
    return Number(right.pid ?? 0) - Number(left.pid ?? 0)
  })
}

export async function readRunRegistries(ssh: SshPort, layout: RemoteLayout): Promise<RunRegistryRecord[]> {
  try {
    const result = await ssh.exec(buildRegistryReadCommand(layout), { timeoutMs: 10_000, maxBytes: 512_000 })
    if (result.code !== 0 || String(result.stdout ?? '').trim() === '') return []
    return sortRunRegistryRecords(parseRegistryBundle(result.stdout))
  } catch {
    // swallow-ok: an unreadable registry only means no known instance, never a connection failure
    return []
  }
}

/** The newest record, kept for callers that only need the instance in front; multi-instance consumers use `readRunRegistries`. */
export async function readRunRegistry(ssh: SshPort, layout: RemoteLayout): Promise<RunRegistryRecord | null> {
  return (await readRunRegistries(ssh, layout))[0] ?? null
}

/** Normalize test doubles and legacy callers: one record and an array are both understood. */
export function registryRecords(
  value: RunRegistryRecord | RunRegistryRecord[] | null | undefined,
): RunRegistryRecord[] {
  if (value == null) return []
  return Array.isArray(value) ? value : [value]
}

/** The record naming this exact instance, when any record in the bundle does. */
export function findInstanceRecord(
  records: readonly RunRegistryRecord[],
  layout: RemoteLayout,
  profile: string,
  pid: number,
): RunRegistryRecord | null {
  return records.find((record) => registryNamesInstance(record, layout, profile, pid)) ?? null
}

/** True when one `run/web.json`-shaped record names the instance of this layout/profile at `pid`: the one ownership rule the stop and restart proof, the launch pipeline and the re-attach/adopt probe all re-check. */
export function registryNamesInstance(
  record: RunRegistryRecord | null,
  layout: RemoteLayout,
  profile: string,
  pid: number,
): boolean {
  if (record === null || record.dshHome !== layout.dshHome || record.profile !== profile) return false
  return isPid(pid) && Number(record.pid) === pid
}

export function registryNamesAnyInstance(
  records: readonly RunRegistryRecord[],
  layout: RemoteLayout,
  profile: string,
  pid: number,
): boolean {
  return findInstanceRecord(records, layout, profile, pid) !== null
}

export function buildRunRegistryRecord(input: RunRegistryInput = {}): PersistedRunRegistry {
  const pid = Number(input.pid ?? 0)
  const port = Number(input.port ?? 0)
  if (!isPid(pid)) throw errors.invalidInput('pid', { zh: 'pid 不合法。', en: 'The pid is invalid.' })
  if (!isPid(port) || port > 65535)
    throw errors.invalidInput('port', { zh: '端口不合法。', en: 'The port is invalid.' })
  const dshHome = String(input.dshHome ?? '').trim()
  if (dshHome === '') {
    throw errors.invalidInput('dshHome', { zh: '远端 DSH_HOME 未知。', en: 'The remote DSH_HOME is unknown.' })
  }
  const record: PersistedRunRegistry = {
    pid,
    port,
    token: typeof input.token === 'string' ? input.token : '',
    startedAt: typeof input.startedAt === 'string' && input.startedAt !== '' ? input.startedAt : nowIso(),
    profile: typeof input.profile === 'string' && input.profile !== '' ? input.profile : DEFAULT_REMOTE_PROFILE,
    version: normalizeVersion(input.version ?? ''),
    dshHome,
    launch: LAUNCH_MARKER,
    origin: input.origin === 'reattach' ? 'reattach' : 'launch',
  }
  if (typeof input.startTime === 'string' && input.startTime !== '') record.startTime = input.startTime
  return record
}

export async function clearRunRegistry(
  ssh: SshPort,
  layout: RemoteLayout,
  pid?: unknown,
): Promise<{ ok: boolean; output: string }> {
  const target = isPid(pid) ? Number(pid) : 0
  const script = `set -u
umask 077
PID=${target}
if [ "$PID" -gt 0 ]; then rm -f ${shellQuote(layout.instancesDir)}/"$PID.json"; fi
LEGACY=${shellQuote(layout.runFile)}
if [ -f "$LEGACY" ]; then
  if [ "$PID" -gt 0 ]; then
    REC_PID=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$LEGACY" 2>/dev/null | head -n 1)
    if [ "\${REC_PID:-}" = "$PID" ]; then rm -f "$LEGACY"; fi
  else
    rm -f "$LEGACY"
  fi
fi
echo "CLEARED"`
  try {
    const result = await ssh.exec(script, { timeoutMs: 10_000 })
    return { ok: result.code === 0, output: String(result.stdout ?? '').trim() }
  } catch (error) {
    // swallow-ok: returned as ok:false and logged by the caller; the next connect re-checks the
    return { ok: false, output: messageOf(error) }
  }
}

function legacyMigrationLines(layout: RemoteLayout, ownPidExpression: string): string {
  return [
    `LEGACY=${shellQuote(layout.runFile)}`,
    `if [ -f "$LEGACY" ]; then`,
    `  OLD_PID=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$LEGACY" 2>/dev/null | head -n 1)`,
    `  if [ -n "\${OLD_PID:-}" ] && [ "$OLD_PID" != "${ownPidExpression}" ] && [ ! -f "$DIR/$OLD_PID.json" ]; then`,
    `    mv -f "$LEGACY" "$DIR/$OLD_PID.json" 2>/dev/null || rm -f "$LEGACY"`,
    `  else`,
    `    rm -f "$LEGACY"`,
    `  fi`,
    `fi`,
  ].join('\n')
}

export function buildWriteRegistryScript(
  layout: RemoteLayout,
  record: RunRegistryRecord | PersistedRunRegistry,
): string {
  const payload = JSON.stringify(record)
  const pid = Number(record.pid ?? 0)
  return `set -eu
umask 077
DIR=${shellQuote(layout.instancesDir)}
mkdir -p "$DIR"
RUN="$DIR/${pid}.json"
${legacyMigrationLines(layout, String(pid))}
TMP="$RUN.tmp.$$"
printf '%s\\n' ${shellQuote(payload)} > "$TMP"
mv -f "$TMP" "$RUN"
echo "REGISTRY-WRITTEN"`
}

export async function writeRunRegistry(
  ssh: SshPort,
  layout: RemoteLayout,
  record: RunRegistryRecord | PersistedRunRegistry,
): Promise<{ ok: boolean; output: string }> {
  const pid = Number(record.pid ?? 0)
  if (!isPid(pid)) return { ok: false, output: 'invalid pid' }
  try {
    const result = await ssh.exec(buildWriteRegistryScript(layout, record), { timeoutMs: 15_000, maxBytes: 8_000 })
    return { ok: result.code === 0 && result.stdout.includes('REGISTRY-WRITTEN'), output: result.stdout.trim() }
  } catch (error) {
    return { ok: false, output: messageOf(error) }
  }
}

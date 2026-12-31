/** Custom attach and management commands: run one user-configured shell command over the live SSH exec
 *  channel (stdio only, no TTY, bounded time and output) and parse the attach output into the remote web
 *  target. A token found here only ever reaches the credential store or memory; diagnostics stay redacted. */
import { ATTACH_COMMAND_MAX_BYTES, ATTACH_COMMAND_TIMEOUT_MS } from '../constants.js'
import { redactText } from '../redact.js'
import type { SshExecResult, SshPort } from '../ssh-port.js'
import { isLoopbackHost, isPid, messageOf, shellQuote } from '../util.js'

export interface CommandTarget {
  port: number
  token: string
  urlHost: string
  pid: number | null
}

export type AttachCommandParseFailure =
  | 'json-failure'
  | 'json-url-missing'
  | 'url-missing'
  | 'url-invalid'
  | 'url-non-loopback'
  | 'url-port'
  | 'token-missing'

export interface AttachCommandParse {
  ok: boolean
  target?: CommandTarget
  source?: 'json' | 'url'
  reason?: AttachCommandParseFailure
  detail?: string
}

export interface CommandRunResult {
  ok: boolean
  code: number | null
  timedOut: boolean
  stdout: string
  stderr: string
  /** A redacted, single-line excerpt for error messages: never raw stdout on success. */
  detail: string
  /** True when the command succeeded only after retrying through a login shell. */
  loginShell?: boolean
}

/** Bound and redact a command diagnostic so a token echoed by a failing command can never reach a view or log. */
export function safeCommandDetail(text: unknown, limit = 300): string {
  const clean = redactText(String(text ?? '').trim())
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean
}

/** Validate one URL-shaped target: http(s), loopback only, a valid port and a non-empty launch token. */
function parseTargetUrl(rawUrl: unknown, pidHint: unknown = null): AttachCommandParse {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return { ok: false, reason: 'url-missing' }
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    // swallow-ok: a malformed URL is reported to the caller as url-invalid, never thrown
    return { ok: false, reason: 'url-invalid' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'url-invalid' }
  const urlHost = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!isLoopbackHost(urlHost)) return { ok: false, reason: 'url-non-loopback' }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  if (!isPid(port) || port > 65535) return { ok: false, reason: 'url-port' }
  const token = parsed.searchParams.get('token') ?? ''
  if (token === '' || token.trim() === '') return { ok: false, reason: 'token-missing' }
  const pid = Number.isInteger(pidHint) && (pidHint as number) > 0 ? (pidHint as number) : null
  return { ok: true, target: { port, token, urlHost, pid }, source: 'url' }
}

/** JSON objects that sit on their own output line and carry `ok` or `url`; a pretty-printed single object is accepted too. */
function attachJsonRecords(stdout: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = []
  const push = (value: unknown): void => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return
    const record = value as Record<string, unknown>
    if ('ok' in record || 'url' in record) records.push(record)
  }
  for (const line of stdout.split(/\r?\n/)) {
    const text = line.trim()
    if (text.length < 2 || !text.startsWith('{') || !text.endsWith('}')) continue
    try {
      push(JSON.parse(text))
    } catch {
      // swallow-ok: a log line that merely starts with a brace is not JSON
    }
  }
  if (records.length === 0) {
    const whole = stdout.trim()
    if (whole.startsWith('{') && whole.endsWith('}')) {
      try {
        push(JSON.parse(whole))
      } catch {
        // swallow-ok: not JSON
      }
    }
  }
  return records
}

/** Parse the stdout of the custom attach command.
 *  - A JSON line carrying `ok`/`url` wins: `ok:false` is a failure, otherwise its loopback URL + token is used.
 *  - Without such a line, the last valid loopback http(s) URL with a token is taken from the output text. */
export function parseAttachCommandOutput(stdout: unknown): AttachCommandParse {
  const text = String(stdout ?? '')
  const records = attachJsonRecords(text)
  if (records.length > 0) {
    const failed = records.find((record) => record.ok === false)
    if (failed !== undefined) {
      const raw =
        typeof failed.error === 'string' ? failed.error : typeof failed.message === 'string' ? failed.message : ''
      const detail = safeCommandDetail(raw)
      return { ok: false, reason: 'json-failure', ...(detail === '' ? {} : { detail }) }
    }
    const good = [...records].reverse().find((record) => record.ok !== false && typeof record.url === 'string')
    if (good === undefined) return { ok: false, reason: 'json-url-missing' }
    const parsed = parseTargetUrl(good.url, good.pid)
    if (!parsed.ok) return parsed
    return { ok: true, target: parsed.target, source: 'json' }
  }
  const candidates = [...text.matchAll(/https?:\/\/[^\s"'<>]+/gi)].map((match) => match[0].replace(/[),.;]+$/, ''))
  if (candidates.length === 0) return { ok: false, reason: 'url-missing' }
  let lastFailure: AttachCommandParse | null = null
  for (const candidate of candidates.reverse()) {
    const parsed = parseTargetUrl(candidate)
    if (parsed.ok) return parsed
    if (lastFailure === null) lastFailure = parsed
  }
  return lastFailure ?? { ok: false, reason: 'url-missing' }
}

/** Run one configured command over the live SSH exec channel: non-interactive stdio, bounded time and output. */
async function execRemoteCommandOnce(ssh: SshPort, command: string, timeoutMs: number): Promise<CommandRunResult> {
  let result: SshExecResult
  try {
    result = await ssh.exec(command, { timeoutMs, maxBytes: ATTACH_COMMAND_MAX_BYTES })
  } catch (error) {
    return {
      ok: false,
      code: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      detail: safeCommandDetail(messageOf(error)),
    }
  }
  const stdout = String(result?.stdout ?? '')
  const stderr = String(result?.stderr ?? '')
  const timedOut = result?.timedOut === true
  const code = typeof result?.code === 'number' && Number.isInteger(result.code) ? result.code : null
  // Prefer the remote command's own error diagnostic; stdout is only used when stderr is empty, and always redacted.
  let jsonDetail = ''
  for (const line of stdout.split(/\r?\n/)) {
    const text = line.trim()
    if (!text.startsWith('{') || !text.endsWith('}')) continue
    try {
      const parsed = JSON.parse(text) as { ok?: unknown; error?: unknown; message?: unknown }
      if (parsed && parsed.ok === false) {
        const raw =
          typeof parsed.error === 'string' ? parsed.error : typeof parsed.message === 'string' ? parsed.message : ''
        jsonDetail = safeCommandDetail(raw)
        break
      }
    } catch {
      // swallow-ok: a non-JSON line is handled by the plain-text fallback below
    }
  }
  const detail = safeCommandDetail(stderr) || jsonDetail || safeCommandDetail(stdout)
  return { ok: code === 0 && !timedOut, code, timedOut, stdout, stderr, detail }
}

/** A command that failed because its executable/wrapper was not in the non-login PATH can succeed under `bash -lc`. */
function shouldRetryWithLoginShell(command: string, result: CommandRunResult): boolean {
  if (result.timedOut) return false
  const trimmed = command.trim()
  // The hardened remote wrapper only allows `dsh_web ...` on the host when sent as the exact bare SSH
  // command; wrapping it in `bash -lc` enters the container and is rejected there. Never wrap dsh_web.
  if (/^(?:dsh_web\b|(?:\/\S*\/)?dsh_web\b)/.test(trimmed)) return false
  if (/^(?:bash|sh|zsh)\s+-l(?:ogin)?c\s/.test(trimmed)) return false
  if (result.code === 127) return true
  const text = `${result.stderr}\n${result.stdout}`
  return /command not found|No such file or directory|not found|当前在容器内|dsh_web 不可用/i.test(text)
}

/** Run one configured command over the live SSH exec channel: non-interactive stdio, bounded time and output.
 *  When the direct exec fails with a missing executable/container-wrapper diagnostic, retry once through a
 *  login shell (`bash -lc <quoted command>`) and report both attempts (redacted) if both fail. */
export async function runRemoteCommand(
  ssh: SshPort,
  command: string,
  options: { timeoutMs?: number } = {},
): Promise<CommandRunResult> {
  const timeoutMs = options.timeoutMs ?? ATTACH_COMMAND_TIMEOUT_MS
  const direct = await execRemoteCommandOnce(ssh, command, timeoutMs)
  if (direct.ok || !shouldRetryWithLoginShell(command, direct)) return direct
  const login = await execRemoteCommandOnce(ssh, `bash -lc ${shellQuote(command)}`, timeoutMs)
  if (login.ok) return { ...login, loginShell: true }
  const detail = safeCommandDetail(
    `direct [${direct.code ?? 'error'}]: ${direct.detail}; login-shell [${login.code ?? 'error'}]: ${login.detail}`,
  )
  return { ...login, detail }
}

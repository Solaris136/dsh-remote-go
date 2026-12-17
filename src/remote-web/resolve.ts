/** Probing the remote DSH web: the `dsh web:` readiness line, pid liveness, adoption, the real version a process
 * runs, and the re-attach probe that refuses a candidate it cannot prove. */
import { DEFAULT_REMOTE_PROFILE } from '../constants.js'
import type { RemoteLayout } from '../layout.js'
import {
  findForeignDshProcesses,
  isUiUp,
  remoteHttpStatus,
  remoteListenPorts,
  remotePortOwnerPid,
  remoteProcessIdentity,
} from '../remote-proc.js'
import type { SshPort } from '../ssh-port.js'
import { isLoopbackHost, isPid, shellQuote } from '../util.js'
import { normalizeVersion } from '../version.js'
import {
  LAUNCH_MARKER,
  findInstanceRecord,
  isPlainObjectValue,
  readRunRegistries,
  registryNamesInstance,
  type RunRegistryRecord,
} from './registry.js'

const WEB_LINE_RE = /dsh web:\s*(https?:\/\/[^\s]+)/

export interface WebLine {
  url: string
  host: string
  port: number
  token: string
  rawLine: string
}

export function parseWebLine(text: unknown): WebLine | null {
  const match = WEB_LINE_RE.exec(String(text ?? ''))
  if (!match) return null
  const rawUrl = match[1]
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  const token = url.searchParams.get('token') ?? ''
  if (!isPid(port)) return null
  return { url: rawUrl, host, port, token, rawLine: match[0] }
}

export async function readWebLineFromLog(ssh: SshPort, layout: RemoteLayout): Promise<WebLine | null> {
  try {
    const result = await ssh.exec(`grep 'dsh web:' ${shellQuote(layout.logFile)} 2>/dev/null | tail -n 1 || true`, {
      timeoutMs: 15_000,
    })
    if (result.code !== 0 || !result.stdout.trim()) return null
    return parseWebLine(result.stdout)
  } catch {
    return null
  }
}

export async function remotePidAlive(ssh: SshPort, pid: number): Promise<boolean> {
  if (!isPid(pid)) return false
  try {
    const result = await ssh.exec(`kill -0 ${pid} 2>/dev/null && echo alive || true`, { timeoutMs: 10_000 })
    return result.stdout.includes('alive')
  } catch {
    return false
  }
}

export interface AdoptedRemoteWeb {
  pid: number
  port: number
  token: string
  url: string
  version: string | null
  profile: string
  dshHome: string
  adopted: true
  origin: 'launch' | 'reattach'
}

/** Why a live instance could not be adopted. Every one of them means "do not silently start a second instance". */
export type StaleRemoteReason = 'unresponsive' | 'no-token' | 'non-loopback'

/** A live, same-profile instance this probe found but could not prove usable: the pipeline asks the user whether to
 * take it over, terminate it, or cancel (issue #103). `port`/`token` are what a patient retry would use. */
export interface StaleRemoteWeb {
  pid: number
  port: number | null
  token: string
  url: string
  version: string | null
  profile: string
  dshHome: string
  origin: 'launch' | 'reattach'
  reason: StaleRemoteReason
}

/** The three states of the adoption probe: an instance to reuse, a live one that needs a decision, or nothing. */
export type AdoptRemoteWebResult =
  | { state: 'adopted'; instance: AdoptedRemoteWeb }
  | { state: 'stale'; instance: StaleRemoteWeb }
  | { state: 'absent'; reason: string }

/** `httpTimeoutSec` widens the readiness probe: the first probe keeps the historical 5 s so a healthy instance is
 * adopted at once, and only a patient take-over asks for more. */
export interface AdoptRemoteWebOptions {
  profile?: string
  httpTimeoutSec?: number
}

export async function adoptRemoteWeb(
  ssh: SshPort,
  layout: RemoteLayout,
  options: AdoptRemoteWebOptions = {},
): Promise<AdoptRemoteWebResult> {
  const profile = options.profile ?? DEFAULT_REMOTE_PROFILE
  const absent = (reason: string): AdoptRemoteWebResult => ({ state: 'absent', reason })
  const records = await readRunRegistries(ssh, layout)
  if (records.length === 0) return absent('no-registry')
  const ours = records.filter(
    (record) =>
      registryNamesInstance(record, layout, profile, Number(record.pid ?? 0)) && record.launch === LAUNCH_MARKER,
  )
  if (ours.length === 0) {
    const anyOurs = records.some((record) => registryNamesInstance(record, layout, profile, Number(record.pid ?? 0)))
    return absent(anyOurs ? 'not-carrier' : 'not-ours')
  }
  // The newest live matching record is the instance to inspect first; dead records are skipped, never adopted.
  let registry: RunRegistryRecord | null = null
  for (const candidate of ours) {
    const candidatePid = Number(candidate.pid ?? 0)
    if (await remotePidAlive(ssh, candidatePid)) {
      registry = candidate
      break
    }
  }
  if (registry === null) return absent('dead')
  const pid = Number(registry.pid ?? 0)
  const origin: 'launch' | 'reattach' = registry.origin === 'reattach' ? 'reattach' : 'launch'
  const version =
    typeof registry.version === 'string' && registry.version !== '' ? normalizeVersion(registry.version) : null
  // The registry is the authority for its own instance: a record written by this plugin keeps the port and (new in
  // 0.3.4) the token, so adoption no longer depends on the shared log's last line (issue #103 item 5).
  const registryPort = Number(registry.port ?? 0)
  const registryToken = typeof registry.token === 'string' ? registry.token.trim() : ''
  // Only a record written before 0.3.4 (or one whose token the launch shell could not carry) needs the shared log at
  // all; reading it is the very dependency this record removed.
  const line =
    registryToken === '' || !isPid(registryPort) || registryPort > 65535 ? await readWebLineFromLog(ssh, layout) : null
  const port = isPid(registryPort) && registryPort <= 65535 ? registryPort : Number(line?.port ?? 0)
  // A log-derived token is only trusted for the very port the record names, and only from a loopback URL: an adopted
  // instance is reached through the loopback tunnel, exactly like a fresh launch.
  const logLine = registryToken === '' && line !== null && line.port === port ? line : null
  const token = registryToken !== '' ? registryToken : (logLine?.token ?? '')
  const url = isPid(port) && token !== '' ? `http://127.0.0.1:${port}/?token=${token}` : ''
  const stale = (reason: StaleRemoteReason): AdoptRemoteWebResult => ({
    state: 'stale',
    instance: {
      pid,
      port: isPid(port) && port <= 65535 ? port : null,
      token,
      url,
      version,
      profile,
      dshHome: layout.dshHome,
      origin,
      reason,
    },
  })
  if (!isPid(port) || port > 65535) return stale('no-token')
  if (logLine !== null && !isLoopbackHost(logLine.host)) return stale('non-loopback')
  if (token === '') return stale('no-token')
  const status = await remoteHttpStatus(ssh, port, { timeoutSec: options.httpTimeoutSec })
  if (!isUiUp(status)) return stale('unresponsive')
  return {
    state: 'adopted',
    instance: {
      pid,
      port,
      token,
      url: url !== '' ? url : `http://127.0.0.1:${port}/?token=${token}`,
      version,
      profile,
      dshHome: layout.dshHome,
      adopted: true,
      origin,
    },
  }
}

export function commandMatchesProfile(command: unknown, profile: unknown): boolean {
  const wanted = String(profile ?? '')
  if (wanted === '') return false
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`--profile[=\\s]+${escaped}(?:\\s|$)`).test(String(command ?? ''))
}

export function versionFromCommand(command: unknown): string | null {
  const match = /@deepseek-ai\/dsh@([^\s'"]+)/.exec(String(command ?? ''))
  return match ? normalizeVersion(match[1]) : null
}

export function dshPackageDirFromCommand(command: unknown): string | null {
  const text = String(command ?? '')
  const marker = '/node_modules/@deepseek-ai/dsh'
  let at = text.indexOf(marker)
  while (at !== -1) {
    if (/^(?:\/lib\/bin\.js|[\s'"]|$)/.test(text.slice(at + marker.length))) {
      let start = at
      while (start > 0 && !/[\s'"]/.test(text[start - 1])) start -= 1
      const dir = text.slice(start, at + marker.length)
      return dir.startsWith('/') && !dir.split('/').includes('..') ? dir : null
    }
    at = text.indexOf(marker, at + marker.length)
  }
  return null
}

export async function remoteDshVersion(ssh: SshPort, command: unknown): Promise<string | null> {
  const pinned = versionFromCommand(command)
  if (pinned) return pinned
  const dir = dshPackageDirFromCommand(command)
  if (dir === null || typeof ssh.readRemoteFile !== 'function') return null
  try {
    const file = await ssh.readRemoteFile(`${dir}/package.json`, { maxBytes: 64 * 1024 })
    const text = Buffer.isBuffer(file?.data) ? file.data.toString('utf8') : String(file?.data ?? '')
    const parsed: unknown = JSON.parse(text)
    const version =
      isPlainObjectValue(parsed) && typeof parsed.version === 'string' ? normalizeVersion(parsed.version) : ''
    return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ? version : null
  } catch {
    // swallow-ok: an unreadable package.json only means the version stays unknown (never assumed)
    return null
  }
}

export type ResolvedRemoteWeb =
  | {
      ok: true
      pid: number
      port: number
      token: string
      url: string
      version: string | null
      profile: string
      dshHome: string
      source: string
    }
  | { ok: false; reason: string }

export async function resolveRemoteWeb(
  ssh: SshPort,
  layout: RemoteLayout,
  options: { profile?: string; timeoutMs?: number } = {},
): Promise<ResolvedRemoteWeb> {
  const profile = options.profile ?? DEFAULT_REMOTE_PROFILE
  const records = await readRunRegistries(ssh, layout)
  const ours = records.filter((record) => registryNamesInstance(record, layout, profile, Number(record.pid ?? 0)))
  const live: RunRegistryRecord[] = []
  for (const record of ours) {
    const pid = Number(record.pid ?? 0)
    if (record.launch === LAUNCH_MARKER && (await remotePidAlive(ssh, pid))) live.push(record)
  }
  const line = await readWebLineFromLog(ssh, layout)
  const versionFor = (pid: number): string | null => {
    const record = findInstanceRecord(ours, layout, profile, pid)
    return typeof record?.version === 'string' && record.version !== '' ? normalizeVersion(record.version) : null
  }
  const listenersByPid = new Map<number, number[]>()
  const listenersOf = async (pid: number): Promise<number[]> => {
    let listeners = listenersByPid.get(pid)
    if (listeners === undefined) {
      listeners = await remoteListenPorts(ssh, pid)
      listenersByPid.set(pid, listeners)
    }
    return listeners
  }
  let tokenlessPort = 0
  let firstFailure: ResolvedRemoteWeb | null = null
  const take = async (pid: number, port: number, source: string): Promise<ResolvedRemoteWeb | null> => {
    const identity = await remoteProcessIdentity(ssh, pid)
    if (identity.ok !== true) return { ok: false, reason: `identity-${identity.reason}` }
    if (!commandMatchesProfile(identity.command, profile)) return { ok: false, reason: 'profile-mismatch' }
    if (identity.dshHome === '' || identity.dshHome !== layout.dshHome)
      return { ok: false, reason: 'dsh-home-mismatch' }
    const token = line !== null && line.port === port ? line.token : ''
    // A candidate that answers HTTP but has no token is not usable: a real DSH answers `/?token=` with 401.
    if (token === '') {
      tokenlessPort = port
      return null
    }
    const proven = await remoteDshVersion(ssh, identity.command)
    return {
      ok: true,
      pid,
      port,
      token,
      url: line.url,
      version: proven ?? versionFor(pid),
      profile,
      dshHome: identity.dshHome,
      source,
    }
  }
  const rememberFailure = (candidate: ResolvedRemoteWeb | null): void => {
    if (candidate !== null && candidate.ok !== true && firstFailure === null) firstFailure = candidate
  }
  for (const record of live) {
    const registryPid = Number(record.pid ?? 0)
    const candidates = [...(await listenersOf(registryPid))]
    if (isPid(Number(record.port ?? 0))) candidates.push(Number(record.port))
    for (const port of [...new Set(candidates.filter((value) => isPid(value) && value <= 65535))]) {
      if (!isUiUp(await remoteHttpStatus(ssh, port))) continue
      const owner = await remotePortOwnerPid(ssh, port)
      if (!isPid(owner) || owner !== registryPid) continue
      const candidate = await take(registryPid, port, 'registry')
      if (candidate?.ok === true) return candidate
      rememberFailure(candidate)
    }
  }
  if (line !== null && isPid(line.port) && isUiUp(await remoteHttpStatus(ssh, line.port))) {
    let pid = 0
    for (const record of live) {
      const registryPid = Number(record.pid ?? 0)
      if ((await listenersOf(registryPid)).includes(line.port)) {
        pid = registryPid
        break
      }
    }
    if (!isPid(pid)) pid = await remotePortOwnerPid(ssh, line.port)
    if (isPid(pid)) {
      const candidate = await take(pid, line.port, 'log')
      if (candidate?.ok === true) return candidate
      rememberFailure(candidate)
    } else {
      firstFailure = { ok: false, reason: 'pid-unknown' }
    }
  }
  const alive = live.length > 0
  const scanned = await findForeignDshProcesses(ssh, { ignorePids: live.map((record) => Number(record.pid)) })
  if (scanned.ok === true) {
    for (const process of scanned.processes) {
      if (!commandMatchesProfile(process.command, profile)) continue
      for (const port of await remoteListenPorts(ssh, process.pid)) {
        if (!isUiUp(await remoteHttpStatus(ssh, port))) continue
        const identity = await remoteProcessIdentity(ssh, process.pid)
        if (identity.ok === true && identity.dshHome === layout.dshHome) return { ok: false, reason: 'no-token' }
      }
    }
  }
  if (firstFailure !== null) return firstFailure
  if (tokenlessPort !== 0) return { ok: false, reason: 'no-token' }
  return { ok: false, reason: alive ? 'no-listener' : 'no-running-web' }
}

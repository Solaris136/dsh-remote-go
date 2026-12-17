/** Orphan-instance clean-up for one connected host (issue #106): protect the live connection, alongside choices and
 * reused pids, list the remaining plugin-owned instances of the same profile + DSH_HOME, and terminate only the pids
 * the user selected after a fresh scan and a kernel start-time re-check. */
import { errors } from '../errors.js'
import type { HostRuntime } from '../host-runtime.js'
import type { RemoteLayout } from '../layout.js'
import type { LiveInstance, scanLiveInstances } from '../remote-web/instances.js'
import type { stopRemoteWeb } from '../remote-web/stop.js'
import { isPid } from '../util.js'

export interface OrphanCandidate {
  pid: number
  /** ISO start time derived from the kernel boot time and `/proc/<pid>/stat`. */
  startedAt: string | null
  port: number | null
  version: string | null
  cpuPercent: number
  rssKb: number
  origin: 'launch' | 'reattach' | null
  registered: boolean
  owned: boolean
}

export interface OrphanCleanupFailure {
  pid: number
  reason: string
}

export interface OrphanScanResult {
  candidates: OrphanCandidate[]
}

export interface OrphanCleanupResult {
  stopped: number[]
  failed: OrphanCleanupFailure[]
  candidates: OrphanCandidate[]
}

export interface OrphanDeps {
  scanInstances: typeof scanLiveInstances
  stopWeb: typeof stopRemoteWeb
}

export function publicOrphanCandidate(instance: LiveInstance): OrphanCandidate {
  return {
    pid: instance.pid,
    startedAt: instance.startedAt,
    port: instance.port,
    version: instance.version,
    cpuPercent: instance.cpuPercent,
    rssKb: instance.rssKb,
    origin: instance.origin,
    registered: instance.registered,
    owned: instance.owned,
  }
}

/** Pids this connection currently depends on or the user explicitly kept alongside. */
export function protectedInstancePids(runtime: HostRuntime): Set<number> {
  const protectedPids = new Set<number>()
  if (isPid(Number(runtime.remote.pid))) protectedPids.add(Number(runtime.remote.pid))
  if (runtime.bound && isPid(Number(runtime.bound.pid))) protectedPids.add(Number(runtime.bound.pid))
  for (const pid of runtime.launched instanceof Map ? runtime.launched.keys() : []) {
    if (isPid(Number(pid))) protectedPids.add(Number(pid))
  }
  for (const pid of Array.isArray(runtime.alongsidePids) ? runtime.alongsidePids : []) {
    if (isPid(Number(pid))) protectedPids.add(Number(pid))
  }
  return protectedPids
}

/** Why a live instance is not offered: protected by the live link, a reused recorded pid, or not plugin-owned. */
export function classifyOrphanCandidates(
  instances: readonly LiveInstance[],
  runtime: HostRuntime,
): Array<LiveInstance & { cleanable: true }> {
  const protectedPids = protectedInstancePids(runtime)
  const candidates: Array<LiveInstance & { cleanable: true }> = []
  for (const instance of instances) {
    if (protectedPids.has(instance.pid)) continue
    if (instance.recordReused) continue
    // #97's marker identifies a plugin launch; a valid registry record identifies older plugin instances too.
    if (!instance.owned && !instance.registered) continue
    candidates.push({ ...instance, cleanable: true })
  }
  return candidates.sort((left, right) => left.pid - right.pid)
}

function unavailable(detail: { zh: string; en: string }, technical?: string) {
  return errors.stopRemoteUnavailable(detail, technical ? { technical } : {})
}

async function freshCandidates(
  runtime: HostRuntime,
  layout: RemoteLayout,
  profile: string,
  deps: OrphanDeps,
): Promise<Array<LiveInstance & { cleanable: true }>> {
  if (!runtime.ssh || runtime.ssh.connected !== true) {
    throw unavailable({
      zh: '清理孤儿实例需要一条已连接的 SSH 会话，请先连接这台主机。',
      en: 'Cleaning up orphan instances needs a live SSH session; connect this host first.',
    })
  }
  const scan = await deps.scanInstances(runtime.ssh, layout, profile)
  if (scan.ok !== true) {
    throw unavailable(
      { zh: '读取远端实例列表失败。', en: 'Could not list live instances on the remote host.' },
      scan.technical,
    )
  }
  return classifyOrphanCandidates(scan.instances, runtime)
}

export async function listOrphanCandidates(
  runtime: HostRuntime,
  layout: RemoteLayout,
  profile: string,
  deps: OrphanDeps,
): Promise<OrphanScanResult> {
  const candidates = await freshCandidates(runtime, layout, profile, deps)
  return { candidates: candidates.map(publicOrphanCandidate) }
}

export function normalizeCleanupPids(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw errors.invalidInput('pids', {
      zh: '请选择至少一个要终止的实例。',
      en: 'Select at least one instance to terminate.',
    })
  }
  const pids: number[] = []
  for (const value of raw) {
    if (!isPid(value)) {
      throw errors.invalidInput('pids', { zh: '实例 pid 不合法。', en: 'An instance pid is invalid.' })
    }
    if (!pids.includes(Number(value))) pids.push(Number(value))
  }
  if (pids.length > 64) {
    throw errors.invalidInput('pids', {
      zh: '一次最多终止 64 个实例。',
      en: 'At most 64 instances can be terminated at once.',
    })
  }
  return pids
}

export async function cleanupOrphanInstances(
  runtime: HostRuntime,
  layout: RemoteLayout,
  profile: string,
  rawPids: unknown,
  deps: OrphanDeps,
): Promise<OrphanCleanupResult> {
  const pids = normalizeCleanupPids(rawPids)
  const candidates = await freshCandidates(runtime, layout, profile, deps)
  const byPid = new Map(candidates.map((candidate) => [candidate.pid, candidate]))
  const stopped: number[] = []
  const failed: OrphanCleanupFailure[] = []
  for (const pid of pids) {
    const candidate = byPid.get(pid)
    if (candidate === undefined) {
      // Current, alongside and reused-record pids are absent from the candidate set: never signal them.
      failed.push({ pid, reason: 'not-candidate' })
      continue
    }
    try {
      const result = await deps.stopWeb(runtime.ssh, layout, {
        pid,
        expectedStartTime: candidate.startTime,
      })
      if (result?.ok === true) stopped.push(pid)
      else failed.push({ pid, reason: typeof result?.reason === 'string' ? result.reason : 'not-confirmed' })
    } catch {
      // swallow-ok: a thrown transport stop is reported per-pid; the remaining selected pids still get their turn
      failed.push({ pid, reason: 'error' })
    }
  }
  let remaining: OrphanCandidate[] = []
  try {
    const scan = await deps.scanInstances(runtime.ssh, layout, profile)
    if (scan.ok === true) remaining = classifyOrphanCandidates(scan.instances, runtime).map(publicOrphanCandidate)
  } catch {
    // swallow-ok: the stop results are already proven; a failed follow-up scan only leaves the list empty
    remaining = []
  }
  return { stopped, failed, candidates: remaining }
}

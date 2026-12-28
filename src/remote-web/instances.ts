/** Remote live-instance inspection for the orphan clean-up entry and the diagnostics instance row (issue #106):
 * scans `/proc` for DSH processes of this exact DSH_HOME/profile, enriches them with `/proc` CPU / RSS / start time,
 * the plugin-owned marker (#97), listening ports, version and the per-pid run registry record. */
import { REMOTE_OWNED_ENV } from '../constants.js'
import type { RemoteLayout } from '../layout.js'
import { remoteListenPorts } from '../remote-proc.js'
import type { SshPort } from '../ssh-port.js'
import { isPid, messageOf, shellQuote } from '../util.js'
import { normalizeVersion } from '../version.js'
import { findInstanceRecord, readRunRegistries, type RunRegistryRecord } from './registry.js'
import { commandMatchesProfile, remoteDshVersion, versionFromCommand } from './resolve.js'

export interface ScannedRemoteProcess {
  pid: number
  startTime: string
  startedAt: string | null
  owned: boolean
  dshHome: string
  command: string
  cpuPercent: number
  rssKb: number
  /** Session id from `/proc/<pid>/stat`; npx and its DSH child share one so they count as one instance. */
  session: string
}

export interface LiveInstance extends ScannedRemoteProcess {
  profile: string
  /** True when a registry record for this pid still matches the live `/proc` identity. */
  registered: boolean
  /** A record exists for this pid but its start time no longer matches: the pid was reused, never kill from it. */
  recordReused: boolean
  origin: 'launch' | 'reattach' | null
  port: number | null
  version: string | null
}

export type InstanceScanResult =
  { ok: true; instances: LiveInstance[] } | { ok: false; reason: 'exec-failed'; technical: string }

export function buildInstanceScanCommand(layout: RemoteLayout): string {
  return `set -u
CLK=$(getconf CLK_TCK 2>/dev/null || echo 100)
BOOT=$(awk '/^btime /{print $2; exit}' /proc/stat 2>/dev/null || echo 0)
NOW=$(date +%s)
for D in /proc/[0-9]*; do
  PID=\${D#/proc/}
  [ -r "$D/cmdline" ] || continue
  [ -r "$D/environ" ] || continue
  CMD=$(tr '\\0' ' ' < "$D/cmdline" 2>/dev/null | tr '\\n\\t' '  ' || true)
  [ -n "$CMD" ] || continue
  case "$CMD" in *@deepseek-ai/dsh*|*"/bin/dsh "*|*" dsh "*) ;; *) continue ;; esac
  ENV_TEXT=$(tr '\\0' '\\n' < "$D/environ" 2>/dev/null || true)
  OWNED=$(printf '%s\\n' "$ENV_TEXT" | sed -n 's/^${REMOTE_OWNED_ENV}=//p' | tail -n 1)
  ENV_HOME=$(printf '%s\\n' "$ENV_TEXT" | sed -n 's/^DSH_HOME=//p' | tail -n 1)
  [ -n "\${ENV_HOME:-}" ] || ENV_HOME="$HOME/.dsh"
  [ "$ENV_HOME" = ${shellQuote(layout.dshHome)} ] || continue
  RAW=$(cat "$D/stat" 2>/dev/null || true)
  [ -n "$RAW" ] || continue
  REST=$(printf '%s' "$RAW" | sed 's/^.*) //')
  set -- $REST
  START=\${20:-}
  UTIME=\${12:-0}
  STIME=\${13:-0}
  PGRP=\${3:-0}
  SESS=\${4:-0}
  [ -n "\${START:-}" ] || continue
  RSS=$(awk '/^VmRSS:/{print $2; exit}' "$D/status" 2>/dev/null || echo 0)
  echo '@@INSTANCE'
  printf 'PID:%s\\nSTART:%s\\nOWNED:%s\\nHOME:%s\\nRSS:%s\\nUTIME:%s\\nSTIME:%s\\nPGRP:%s\\nSESS:%s\\nCLK:%s\\nBOOT:%s\\nNOW:%s\\nCMD:%s\\n' "$PID" "$START" "$OWNED" "$ENV_HOME" "$RSS" "$UTIME" "$STIME" "$PGRP" "$SESS" "$CLK" "$BOOT" "$NOW" "$CMD"
done`
}

function positiveNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

export function parseInstanceScanOutput(stdout: unknown): ScannedRemoteProcess[] {
  const processes: ScannedRemoteProcess[] = []
  let fields: Record<string, string> | null = null
  const flush = (): void => {
    if (fields === null) return
    const pid = Number(fields.PID)
    const startTime = fields.START ?? ''
    if (isPid(pid) && startTime !== '') {
      const clk = positiveNumber(fields.CLK, 100) || 100
      const boot = positiveNumber(fields.BOOT)
      const now = positiveNumber(fields.NOW)
      const startSeconds = boot > 0 ? boot + Number(startTime) / clk : 0
      const startedAt = startSeconds > 0 ? new Date(startSeconds * 1000).toISOString() : null
      const utime = positiveNumber(fields.UTIME)
      const stime = positiveNumber(fields.STIME)
      const elapsed = now > startSeconds && startSeconds > 0 ? now - startSeconds : 0
      const cpuPercent = elapsed > 0 ? Math.round(((utime + stime) / clk / elapsed) * 1000) / 10 : 0
      const command = fields.CMD ?? ''
      processes.push({
        pid,
        startTime,
        startedAt,
        // #97's environment marker; pre-#97 plugin launches used the plugin's own managed Node path too.
        owned: (typeof fields.OWNED === 'string' && fields.OWNED.trim() !== '') || /\/remote-go\/node\//.test(command),
        dshHome: fields.HOME ?? '',
        command,
        cpuPercent,
        rssKb: Math.round(positiveNumber(fields.RSS)),
        session: (fields.SESS ?? '') !== '' && fields.SESS !== '0' ? fields.SESS : (fields.PGRP ?? ''),
      })
    }
    fields = null
  }
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (line === '@@INSTANCE') {
      flush()
      fields = {}
      continue
    }
    if (fields === null) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    fields[line.slice(0, colon)] = line.slice(colon + 1)
  }
  flush()
  return processes
}

/** A recorded pid only belongs to this live process while its kernel start time still agrees with the record. */
export function recordMatchesProcess(record: RunRegistryRecord, process: ScannedRemoteProcess): boolean {
  if (typeof record.startTime === 'string' && record.startTime !== '' && process.startTime !== '') {
    return record.startTime === process.startTime
  }
  const recordedMs = Date.parse(String(record.startedAt ?? ''))
  const startedMs = process.startedAt ? Date.parse(process.startedAt) : Number.NaN
  if (Number.isFinite(recordedMs) && Number.isFinite(startedMs)) {
    // A record is written at or after process start; a process that began well after the record is a reused pid.
    return startedMs <= recordedMs + 5_000
  }
  return true
}

export async function scanLiveInstances(
  ssh: SshPort,
  layout: RemoteLayout,
  profile: string,
): Promise<InstanceScanResult> {
  let processes: ScannedRemoteProcess[]
  try {
    const result = await ssh.exec(buildInstanceScanCommand(layout), { timeoutMs: 20_000, maxBytes: 512_000 })
    if (result.code !== 0) {
      return { ok: false, reason: 'exec-failed', technical: String(result.stderr ?? '').slice(0, 500) }
    }
    processes = parseInstanceScanOutput(result.stdout)
  } catch (error) {
    // swallow-ok: the transport throw is returned as the typed exec-failed scan outcome for the caller to explain
    return { ok: false, reason: 'exec-failed', technical: messageOf(error) }
  }
  let records: RunRegistryRecord[] = []
  try {
    records = await readRunRegistries(ssh, layout)
  } catch {
    // swallow-ok: an unreadable registry still leaves live processes visible through the /proc scan
    records = []
  }
  const groups = new Map<string, ScannedRemoteProcess[]>()
  for (const process of processes) {
    if (process.dshHome !== layout.dshHome) continue
    if (!commandMatchesProfile(process.command, profile)) continue
    const key = process.session !== '' && process.session !== '0' ? `s:${process.session}` : `p:${process.pid}`
    const group = groups.get(key)
    if (group) group.push(process)
    else groups.set(key, [process])
  }
  const instances: LiveInstance[] = []
  for (const group of groups.values()) {
    const members = group.map((process) => ({
      process,
      record: findInstanceRecord(records, layout, profile, process.pid),
    }))
    const valid = members.find((entry) => entry.record !== null && recordMatchesProcess(entry.record, entry.process))
    const record = valid?.record ?? null
    const registered = valid !== undefined
    const recordReused = valid === undefined && members.some((entry) => entry.record !== null)
    // Prefer the registry's pid, then the session leader (setsid makes it the group wrapper), then the lowest pid.
    const representative =
      valid?.process ??
      group.find((process) => process.session !== '' && process.pid === Number(process.session)) ??
      group.slice().sort((left, right) => left.pid - right.pid)[0]
    const ports = [
      ...new Set((await Promise.all(group.map((process) => remoteListenPorts(ssh, process.pid)))).flat()),
    ].sort((left, right) => left - right)
    const versionFromRecord =
      registered && typeof record.version === 'string' && record.version !== '' ? normalizeVersion(record.version) : ''
    const recordedPort = registered ? Number(record.port ?? 0) : 0
    const fallbackPort = isPid(recordedPort) && recordedPort <= 65535 ? recordedPort : null
    const version =
      versionFromRecord ||
      group.map((process) => versionFromCommand(process.command)).find((value) => value && value !== '') ||
      (await remoteDshVersion(ssh, representative.command))
    const cpuPercent = Math.round(group.reduce((sum, process) => sum + process.cpuPercent, 0) * 10) / 10
    const rssKb = group.reduce((sum, process) => sum + process.rssKb, 0)
    instances.push({
      ...representative,
      owned: group.some((process) => process.owned),
      cpuPercent,
      rssKb,
      profile,
      registered,
      recordReused,
      origin: registered ? (record.origin === 'reattach' ? 'reattach' : 'launch') : null,
      port: ports[0] ?? fallbackPort,
      version: version || null,
    })
  }
  return { ok: true, instances }
}

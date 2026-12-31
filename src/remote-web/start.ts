/** Starting the remote DSH web: the launch command, the browser-carrier overlay probe, the detached launch script
 * and the `dsh web:` handshake. A launch that fails after its process started stops that pid. */
import type { LaunchPlan } from '../bootstrap.js'
import { DEFAULT_REMOTE_PROFILE, REMOTE_OWNED_ENV, REMOTE_START_TIMEOUT_MS } from '../constants.js'
import { errors, type NpmLogDiagnostics, type RemoteStartFailurePhase } from '../errors.js'
import { remoteLayout } from '../layout.js'
import type { RemoteLayout } from '../layout.js'
import type { SshPort } from '../ssh-port.js'
import { headTail, isLoopbackHost, isPid, messageOf, shellQuote } from '../util.js'
import { normalizeVersion } from '../version.js'
import { LAUNCH_MARKER } from './registry.js'
import { parseWebLine, remotePidAlive } from './resolve.js'
import { stopRemoteWeb } from './stop.js'

export const BROWSER_CARRIER_PATCH_FILE = 'browser-carrier.patch.yml'

const BROWSER_CARRIER_PATCH = `# Written by dsh-remote-go. The remote window is a browser client, so the
# Remote-Event carrier (api-remotes) must stay enabled even when a profile
# bundle disables it for a native-UI companion.
- id: api-remotes
  disabled: false`

export interface LaunchedPid {
  pid: number
  port: number
}

export interface BrowserCarrierResult {
  status: 'patched' | 'clear' | 'unknown'
  patchPath: string | null
}

export interface StartedRemoteWeb {
  pid: number
  port: number
  token: string
  url: string
  logPath: string
  startedAt: string
  rawLine: string
  profile: string
  dshHome: string
  browserCarrier: BrowserCarrierResult['status']
}

export function buildStartCommand(
  plan: LaunchPlan,
  layout: RemoteLayout,
  options: { profile?: string; patchPath?: string | null; remotePort?: number } = {},
): string {
  const profile = options.profile ?? plan.profile ?? DEFAULT_REMOTE_PROFILE
  const patch = options.patchPath ? `--patch ${shellQuote(options.patchPath)} ` : ''
  const requestedPort = Number(options.remotePort)
  const remotePort = Number.isInteger(requestedPort) && requestedPort >= 1 && requestedPort <= 65535 ? requestedPort : 0
  const args = `${patch}--profile ${shellQuote(profile)} --no-open --port ${remotePort}`
  const pathPrefix = plan.start.nodeBinDir ? `PATH=${shellQuote(plan.start.nodeBinDir)}:"$PATH" ` : ''
  return `env DSH_HOME=${shellQuote(layout.dshHome)} ${REMOTE_OWNED_ENV}=1 ${pathPrefix}${shellQuote(plan.start.npxPath ?? 'npx')} -y @deepseek-ai/dsh@${normalizeVersion(plan.start.targetVersion)} ${args}`
}

export function buildBrowserCarrierProbe(plan: LaunchPlan, layout: RemoteLayout, profile: string): string {
  const pathPrefix = plan.start.nodeBinDir ? `PATH=${shellQuote(plan.start.nodeBinDir)}:"$PATH" ` : ''
  const dumpFile = shellQuote(`${layout.root}/profile-dump.yml`)
  const errorFile = shellQuote(`${layout.root}/profile-dump.err`)
  const patchFile = shellQuote(`${layout.root}/${BROWSER_CARRIER_PATCH_FILE}`)
  return `set -u
umask 077
mkdir -p ${shellQuote(layout.root)}
DUMP=${dumpFile}
DUMP_ERR=${errorFile}
if ! env DSH_HOME=${shellQuote(layout.dshHome)} ${REMOTE_OWNED_ENV}=1 ${pathPrefix}${shellQuote(plan.start.npxPath ?? 'npx')} -y @deepseek-ai/dsh@${normalizeVersion(plan.start.targetVersion)} --profile ${shellQuote(profile)} --dump-config > "$DUMP" 2>"$DUMP_ERR"; then
  echo "DUMP-FAILED"
  # The probe failure used to be a debug line with no reason: hand its stderr back so the warning names it (#96).
  tail -n 20 "$DUMP_ERR" 2>/dev/null || true
  rm -f "$DUMP" "$DUMP_ERR"
  exit 0
fi
if grep -A6 'id: api-remotes' "$DUMP" | grep -q 'disabled: true'; then
  cat > ${patchFile} <<'DSH_REMOTE_GO_PATCH'
${BROWSER_CARRIER_PATCH}
DSH_REMOTE_GO_PATCH
  echo "PATCH"
else
  echo "CLEAR"
fi
rm -f "$DUMP" "$DUMP_ERR"`
}

export async function ensureBrowserCarrier(
  ssh: SshPort,
  options: {
    plan: LaunchPlan
    layout: RemoteLayout
    profile: string
    onLine?: (line: string) => void
    /** A probe failure is user-relevant: a profile dump can fail exactly when the launch will (issue #96). */
    onNotice?: (line: string) => void
  },
): Promise<BrowserCarrierResult> {
  try {
    const result = await ssh.exec(buildBrowserCarrierProbe(options.plan, options.layout, options.profile), {
      timeoutMs: 60_000,
      maxBytes: 64_000,
    })
    if (result.code === 0 && result.stdout.includes('PATCH')) {
      options.onLine?.('browser carrier: the profile disables api-remotes; re-enabling it for this launch')
      return { status: 'patched', patchPath: `${options.layout.root}/${BROWSER_CARRIER_PATCH_FILE}` }
    }
    if (result.code === 0 && result.stdout.includes('CLEAR')) {
      options.onLine?.('browser carrier: api-remotes is enabled by the profile')
      return { status: 'clear', patchPath: null }
    }
    options.onNotice?.(`browser carrier: profile probe failed (${headTail(result.stdout + result.stderr, 300)})`)
    return { status: 'unknown', patchPath: null }
  } catch (error) {
    // swallow-ok: launching without the overlay keeps the start error (missing profile, npx failure)
    options.onNotice?.(`browser carrier: probe failed (${messageOf(error)})`)
    return { status: 'unknown', patchPath: null }
  }
}

export function buildStartScript(
  startCommand: string,
  layout: RemoteLayout,
  options: { waitSeconds?: number; version?: string; profile?: string } = {},
): string {
  const waitSeconds = options.waitSeconds ?? Math.ceil(REMOTE_START_TIMEOUT_MS / 1000)
  const version = normalizeVersion(options.version ?? '')
  const profile = options.profile ?? DEFAULT_REMOTE_PROFILE
  const logFile = shellQuote(layout.logFile)
  const instancesDir = shellQuote(layout.instancesDir)
  const legacyFile = shellQuote(layout.runFile)
  // `umask 077` keeps the log (which carries the launch URL with its token) private; the run registry is written to
  // a temp file and renamed, so a reader never sees a half-written record. The record also keeps the token when the URL
  // has one the shell can carry verbatim, so adopting it no longer has to read the shared log's last line (issue #103).
  // Each instance writes its own `run/instances/<pid>.json`, preserving any live record of another pid (issue #106).
  const startedAtPlaceholder = '$(date -u +%Y-%m-%dT%H:%M:%SZ)'
  return `set -eu
umask 077
mkdir -p ${shellQuote(layout.logsDir)} ${instancesDir} ${shellQuote(layout.stateHome)}
LOG=${logFile}
: > "$LOG"
chmod 600 "$LOG" 2>/dev/null || true
cd "$HOME"
setsid nohup bash -lc ${shellQuote(startCommand)} >> "$LOG" 2>&1 < /dev/null &
PID=$!
echo "PID:$PID"
i=0
while [ "$i" -lt ${waitSeconds} ]; do
  if grep -q 'dsh web:' "$LOG" 2>/dev/null; then break; fi
  if ! kill -0 "$PID" 2>/dev/null; then
    echo "EXITED:$PID"
    echo "---LOG---"
    tail -n 60 "$LOG" 2>/dev/null || true
    exit 3
  fi
  i=$((i+1))
  sleep 1
done
LINE=$(grep -m1 'dsh web:' "$LOG" 2>/dev/null || true)
if [ -z "$LINE" ]; then
  echo "TIMEOUT"
  echo "---LOG---"
  tail -n 60 "$LOG" 2>/dev/null || true
  exit 4
fi
echo "LINE:$LINE"
PORT=$(printf '%s' "$LINE" | sed -n 's#.*127\\.0\\.0\\.1:\\([0-9][0-9]*\\)/.*#\\1#p')
if [ -z "$PORT" ]; then PORT=$(printf '%s' "$LINE" | sed -n 's#.*:\\([0-9][0-9]*\\)/.*#\\1#p'); fi
# The raw query value, not the decoded one: the record must hold what the client can put back into a URL. Anything
# outside this allow-list is dropped rather than JSON-escaped by hand (percent-escapes, quotes, backslashes).
TOKEN=$(printf '%s' "$LINE" | sed -n 's#.*[?&]token=##p' | sed 's#[&#].*##')
case "$TOKEN" in *[!A-Za-z0-9._~+/=-]*) TOKEN="" ;; esac
PROC_START=""
if [ -r "/proc/$PID/stat" ]; then
  PROC_START=$(sed 's/^.*) //' "/proc/$PID/stat" 2>/dev/null | awk '{print $20}')
fi
DIR=${instancesDir}
RUN="$DIR/$PID.json"
LEGACY=${legacyFile}
if [ -f "$LEGACY" ]; then
  OLD_PID=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$LEGACY" 2>/dev/null | head -n 1)
  if [ -n "\${OLD_PID:-}" ] && [ "$OLD_PID" != "$PID" ] && [ ! -f "$DIR/$OLD_PID.json" ]; then
    mv -f "$LEGACY" "$DIR/$OLD_PID.json" 2>/dev/null || rm -f "$LEGACY"
  else
    rm -f "$LEGACY"
  fi
fi
TMP="$RUN.tmp.$$"
printf '{"pid":%s,"port":%s,"token":"%s","startedAt":"%s","startTime":"%s","profile":%s,"version":%s,"dshHome":%s,"launch":"${LAUNCH_MARKER}","origin":"launch"}\\n' "$PID" "\${PORT:-0}" "$TOKEN" "${startedAtPlaceholder}" "$PROC_START" ${shellQuote(JSON.stringify(profile))} ${shellQuote(JSON.stringify(version))} ${shellQuote(JSON.stringify(layout.dshHome))} > "$TMP"
mv -f "$TMP" "$RUN"
echo "DONE:$PID:$PORT"
`
}

export function parseLaunchedPid(text: unknown): LaunchedPid {
  const combined = String(text ?? '')
  const done = /DONE:(\d+):(\d+)/.exec(combined)
  if (done) return { pid: Number(done[1]), port: Number(done[2]) }
  const started = /(?:^|\n)PID:(\d+)\s*(?:\n|$)/.exec(combined)
  return started ? { pid: Number(started[1]), port: 0 } : { pid: 0, port: 0 }
}

/** The newest remote npm debug log, or the one reason it cannot be read. Never throws: a diagnostic read failing must
 * not replace the start failure that asked for it. */
export async function readRemoteNpmLogDiagnostics(
  ssh: SshPort,
  options: { timeoutMs?: number } = {},
): Promise<NpmLogDiagnostics> {
  try {
    const result = await ssh.exec(buildNpmLogProbeCommand(), {
      timeoutMs: options.timeoutMs ?? 8_000,
      maxBytes: 64_000,
    })
    if (result.code !== 0) return { status: 'unknown' }
    return parseNpmLogProbe(result.stdout)
  } catch {
    // swallow-ok: the npm log is best-effort evidence; the start error still carries its launch output
    return { status: 'unknown' }
  }
}

/** The remote-side probe: prove whether `~/.npm/_logs` is writable, then hand back the newest debug log's tail. */
export function buildNpmLogProbeCommand(): string {
  return `set -u
LOG_DIR="$HOME/.npm/_logs"
if [ ! -d "$LOG_DIR" ]; then echo "NPM-LOGS:missing"; exit 0; fi
PROBE="$LOG_DIR/.dsh-remote-go-probe.$$"
if ! (: > "$PROBE") 2>/dev/null; then echo "NPM-LOGS:unwritable"; exit 0; fi
rm -f "$PROBE" 2>/dev/null || true
LATEST=$(ls -1t "$LOG_DIR"/*-debug-0.log 2>/dev/null | head -n 1)
if [ -z "$LATEST" ]; then echo "NPM-LOGS:empty"; exit 0; fi
echo "NPM-LOGS:found"
echo "NPM-PATH:$LATEST"
tail -n 40 "$LATEST" 2>/dev/null || true`
}

export function parseNpmLogProbe(stdout: unknown): NpmLogDiagnostics {
  const text = String(stdout ?? '')
  const status = /^NPM-LOGS:(missing|empty|unwritable|found)$/m.exec(text)?.[1]
  if (status === undefined) return { status: 'unknown' }
  if (status !== 'found') return { status: status as NpmLogDiagnostics['status'] }
  const result: NpmLogDiagnostics = { status: 'found' }
  const path = /^NPM-PATH:(.+)$/m.exec(text)?.[1]?.trim()
  if (path) result.path = path
  const bodyStart = text.search(/^NPM-PATH:.*$/m)
  const body = bodyStart < 0 ? '' : text.slice(text.indexOf('\n', bodyStart) + 1).trim()
  const tail = headTail(body, 4_000).trim()
  if (tail !== '') result.tail = tail
  return result
}

/** Which failure the launch script proved: it exited, it waited out the window, or it started without a usable URL. */
export function startFailurePhase(text: unknown, code?: number): RemoteStartFailurePhase {
  const value = String(text ?? '')
  if (/(?:^|\n)EXITED:\d+/.test(value) || code === 3) return 'exited'
  if (/(?:^|\n)TIMEOUT(?:\n|$)/.test(value) || code === 4) return 'timeout'
  if (code === 0 || /(?:^|\n)(?:DONE|LINE):/.test(value)) return 'unparseable'
  return 'unknown'
}

export async function startRemoteWeb(
  ssh: SshPort,
  options: {
    plan: LaunchPlan
    layout?: RemoteLayout
    home?: string
    profile?: string
    /** Remote DSH web port; 0 or omitted keeps the OS-assigned random port. */
    remotePort?: number
    timeoutMs?: number
    onLine?: (line: string) => void
    /** A user-visible warning (currently the browser-carrier probe): failures there are not debug noise. */
    onNotice?: (line: string) => void
  },
): Promise<StartedRemoteWeb> {
  const layout = options.layout ?? remoteLayout(options.home)
  const profile = options.profile ?? options.plan.profile ?? DEFAULT_REMOTE_PROFILE
  const carrier = await ensureBrowserCarrier(ssh, {
    plan: options.plan,
    layout,
    profile,
    onLine: options.onLine,
    onNotice: options.onNotice,
  })
  const startCommand = buildStartCommand(options.plan, layout, {
    profile,
    patchPath: carrier.patchPath,
    remotePort: options.remotePort ?? 0,
  })
  const script = buildStartScript(startCommand, layout, {
    waitSeconds: Math.ceil((options.timeoutMs ?? REMOTE_START_TIMEOUT_MS) / 1000),
    version: options.plan.start.targetVersion,
    profile,
  })
  const lines: string[] = []
  const result = await ssh.exec(script, {
    timeoutMs: (options.timeoutMs ?? REMOTE_START_TIMEOUT_MS) + 30_000,
    maxBytes: 200_000,
    onStdout: (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line === '') continue
        lines.push(line)
        options.onLine?.(line)
      }
    },
  })
  // The launch script prints its pid before it waits, so a failure can still stop what it started.
  const combined = `${result.stdout}\n${result.stderr}`
  const launched = parseLaunchedPid(combined)
  /** Stop what this launch started before its error surfaces: a failed start must not leave an orphan behind. */
  const stopLaunched = async (): Promise<void> => {
    if (!isPid(launched.pid)) return
    let alive = false
    try {
      alive = await remotePidAlive(ssh, launched.pid)
    } catch {
      // swallow-ok: an unreadable liveness check means "cannot prove it is ours", so no signal
    }
    if (alive) {
      const stopped = await stopRemoteWeb(ssh, layout, { pid: launched.pid })
      const outcome = stopped.ok === true ? 'it was stopped' : 'it could not be stopped'
      options.onLine?.(`start failed after pid ${launched.pid} was launched; ${outcome}`)
    }
  }
  const failed = async (error: unknown): Promise<unknown> => {
    await stopLaunched()
    return error
  }
  /** A start failure: stop the pid, then read the npm debug log so the panel carries the real cause (issue #96). */
  const failStart = async (phase: RemoteStartFailurePhase): Promise<unknown> => {
    await stopLaunched()
    const npm = await readRemoteNpmLogDiagnostics(ssh)
    return errors.remoteDshStartFailed(headTail(combined, 1500), { phase, npm })
  }
  if (result.code !== 0) throw await failStart(startFailurePhase(combined, result.code))
  const parsed = parseWebLine(combined)
  if (!parsed) throw await failStart(startFailurePhase(combined, result.code))
  if (!isLoopbackHost(parsed.host)) {
    throw await failed(
      errors.remoteUiUnreachable({
        zh: `远端 DSH 宣布的地址不是回环地址（${parsed.host}），无法安全地经 SSH 隧道访问。`,
        en: `The remote DSH advertised a non-loopback host (${parsed.host}); it cannot be reached safely through the SSH tunnel.`,
      }),
    )
  }
  return {
    pid: launched.pid,
    port: parsed.port,
    token: parsed.token,
    url: parsed.url,
    logPath: layout.logFile,
    startedAt: new Date().toISOString(),
    rawLine: parsed.rawLine,
    profile,
    dshHome: layout.dshHome,
    browserCarrier: carrier.status,
  }
}

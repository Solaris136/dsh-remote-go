/** Stopping one remote DSH web instance: resolve the pid to signal, verify its recorded identity when asked, terminate it,
 * and drop only its own registry file after the stop is confirmed, so a surviving (or another) instance stays known. */
import type { RemoteLayout } from '../layout.js'
import { remotePortOwnerPid } from '../remote-proc.js'
import type { SshPort } from '../ssh-port.js'
import { isPid, messageOf, shellQuote } from '../util.js'
import { readRunRegistries } from './registry.js'
import { readWebLineFromLog } from './resolve.js'

export interface StopRemoteWebResult {
  ok: boolean
  reason?: string
  output: string
}

export interface StopRemoteWebOptions {
  pid?: unknown
  /** Kernel start ticks from `/proc/<pid>/stat`; when set, the stop script refuses a pid that no longer matches (issue #106). */
  expectedStartTime?: string
}

export async function stopRemoteWeb(
  ssh: SshPort,
  layout: RemoteLayout,
  options: StopRemoteWebOptions = {},
): Promise<StopRemoteWebResult> {
  let pid = Number(options.pid ?? 0)
  if (!isPid(pid)) {
    const records = await readRunRegistries(ssh, layout)
    pid = Number(records[0]?.pid ?? 0)
  }
  if (!isPid(pid)) {
    const line = await readWebLineFromLog(ssh, layout)
    const owner = line && isPid(line.port) ? Number(await remotePortOwnerPid(ssh, line.port)) : 0
    pid = isPid(owner) ? owner : 0
  }
  const expected = typeof options.expectedStartTime === 'string' ? options.expectedStartTime : ''
  const script = `set -u
umask 077
DIR=${shellQuote(layout.instancesDir)}
LEGACY=${shellQuote(layout.runFile)}
PID=${isPid(pid) ? pid : 0}
if [ "$PID" -eq 0 ] && [ -f "$LEGACY" ]; then
  PID=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$LEGACY" | head -n 1)
fi
PID="\${PID:-0}"
if [ "$PID" -eq 0 ]; then
  echo "NO-TARGET"
  exit 5
fi
RUN="$DIR/$PID.json"
drop_own_record() {
  rm -f "$RUN"
  if [ ! -f "$LEGACY" ]; then return 0; fi
  REC_PID=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$LEGACY" 2>/dev/null | head -n 1)
  if [ "\${REC_PID:-}" = "$PID" ]; then rm -f "$LEGACY"; fi
}
if ! kill -0 "$PID" 2>/dev/null; then
  echo "GONE:$PID"
  drop_own_record
  exit 0
fi
EXPECTED=${shellQuote(expected)}
if [ -n "$EXPECTED" ]; then
  CURRENT=$(sed 's/^.*) //' "/proc/$PID/stat" 2>/dev/null | awk '{print $20}')
  if [ "\${CURRENT:-}" != "$EXPECTED" ]; then
    echo "IDENTITY-CHANGED:$PID"
    exit 7
  fi
fi
kill -TERM "-$PID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null || true
n=0
while [ "$n" -lt 20 ]; do
  kill -0 "$PID" 2>/dev/null || break
  n=$((n+1))
  sleep 0.5
done
if kill -0 "$PID" 2>/dev/null; then
  kill -KILL "-$PID" 2>/dev/null || kill -KILL "$PID" 2>/dev/null || true
  n=0
  while [ "$n" -lt 10 ]; do
    kill -0 "$PID" 2>/dev/null || break
    n=$((n+1))
    sleep 0.5
  done
fi
if kill -0 "$PID" 2>/dev/null; then
  echo "ALIVE:$PID"
  exit 6
fi
drop_own_record
echo "STOPPED:$PID"
`
  try {
    const result = await ssh.exec(script, { timeoutMs: 40_000 })
    const output = result.stdout.trim()
    if (output.includes('NO-TARGET')) return { ok: false, reason: 'no-target', output }
    if (output.includes('IDENTITY-CHANGED:')) return { ok: false, reason: 'identity-changed', output }
    if (output.includes('ALIVE:')) return { ok: false, reason: 'alive', output }
    if (result.code !== 0) return { ok: false, reason: 'not-confirmed', output }
    return { ok: true, output }
  } catch (error) {
    // swallow-ok: a throw here is a transport failure, reported as an unconfirmed stop so the caller
    return { ok: false, reason: 'error', output: messageOf(error) }
  }
}

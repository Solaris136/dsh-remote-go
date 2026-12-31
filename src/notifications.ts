/** Windows-side system notifications for the remote UI: sanitize user-visible copy and hand it to a
 * short-lived PowerShell toast; unsupported platforms and failures degrade to `delivered: false`. */
import { spawn } from 'node:child_process'

export interface SystemNotification {
  title: string
  body: string
  tag: string
  silent: boolean
}
export interface NotificationDelivery {
  delivered: boolean
  reason?: 'unsupported' | 'failed'
  deduped?: boolean
}
export interface NotificationOptions {
  platform?: NodeJS.Platform
  spawnImpl?: typeof spawn
  timeoutMs?: number
}
const MAX_TITLE = 120
const MAX_BODY = 500
const MAX_TAG = 64
/** Strip control characters, collapse whitespace and cap a user-visible field. */
function cleanField(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}
export function normalizeNotification(input: unknown): SystemNotification | null {
  if (!input || typeof input !== 'object') return null
  const row = input as Record<string, unknown>
  const title = cleanField(row.title, MAX_TITLE)
  const body = cleanField(row.body, MAX_BODY)
  if (title === '' && body === '') return null
  const tag = cleanField(row.tag, MAX_TAG)
    .replace(/[^A-Za-z0-9_.:-]/g, '')
    .slice(0, MAX_TAG)
  return { title: title || 'DeepSeek Harness', body, tag, silent: row.silent === true }
}
export function notificationsSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
}
/** The toast script receives its text through environment variables, so no guest copy becomes code. */
export const TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
  '$title = [System.Security.SecurityElement]::Escape([Environment]::GetEnvironmentVariable("DRG_TOAST_TITLE"))',
  '$body = [System.Security.SecurityElement]::Escape([Environment]::GetEnvironmentVariable("DRG_TOAST_BODY"))',
  "$audio = ''",
  'if ([Environment]::GetEnvironmentVariable("DRG_TOAST_SILENT") -eq "true") { $audio = \'<audio silent="true"/>\' }',
  'if ([string]::IsNullOrEmpty($body)) {',
  '  $xmlText = "<toast launch=`"dsh://open`" activationType=`"protocol`"><visual><binding template=`"ToastText01`"><text id=`"1`">$title</text></binding></visual>$audio</toast>"',
  '} else {',
  '  $xmlText = "<toast launch=`"dsh://open`" activationType=`"protocol`"><visual><binding template=`"ToastText02`"><text id=`"1`">$title</text><text id=`"2`">$body</text></binding></visual>$audio</toast>"',
  '}',
  '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$doc.LoadXml($xmlText)',
  '$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)',
  "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)',
  '$notifier.Show($toast)',
].join('\n')
function powershellPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot || env.windir || 'C:\\Windows'
  return root.replace(/[\\/]+$/, '') + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
}
/** Deliver one toast. The click activation is the shell's own `dsh://open` protocol, which focuses DSH. */
export function deliverSystemNotification(
  input: SystemNotification,
  options: NotificationOptions = {},
): Promise<NotificationDelivery> {
  const platform = options.platform ?? process.platform
  if (!notificationsSupported(platform)) return Promise.resolve({ delivered: false, reason: 'unsupported' })
  const spawnImpl = options.spawnImpl ?? spawn
  const timeoutMs = options.timeoutMs ?? 10000
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: NotificationDelivery) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let child
    try {
      child = spawnImpl(
        powershellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
        {
          env: {
            ...process.env,
            DRG_TOAST_TITLE: input.title,
            DRG_TOAST_BODY: input.body,
            DRG_TOAST_SILENT: input.silent === true ? 'true' : 'false',
          },
          windowsHide: true,
          stdio: ['pipe', 'ignore', 'ignore'],
        },
      )
    } catch {
      // swallow-ok: a spawn failure is reported as an undelivered toast below
      finish({ delivered: false, reason: 'failed' })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // swallow-ok: the toast host already exited
      }
      finish({ delivered: false, reason: 'failed' })
    }, timeoutMs)
    if (typeof timer === 'object' && timer !== null && typeof (timer as { unref?: () => void }).unref === 'function')
      (timer as { unref: () => void }).unref()
    child.once('error', () => {
      clearTimeout(timer)
      finish({ delivered: false, reason: 'failed' })
    })
    child.once('close', (code: number | null) => {
      clearTimeout(timer)
      finish(code === 0 ? { delivered: true } : { delivered: false, reason: 'failed' })
    })
    try {
      // `powershell -Command -` runs a multi-line `if { … }` block only after a blank line ends it: send two newlines.
      child.stdin?.end(TOAST_SCRIPT + '\n\n')
    } catch {
      // swallow-ok: a closed toast host cannot accept the script, reported as undelivered
      clearTimeout(timer)
      finish({ delivered: false, reason: 'failed' })
    }
  })
}

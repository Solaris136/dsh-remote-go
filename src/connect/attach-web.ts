/** Attach to an already running remote DSH web: resolve its port and launch token from the host's attach URL
 *  (with the token kept in the credential store or memory) or from the last `dsh web:` line in a configured remote
 *  log file. Nothing here launches or stops a remote process. */
import type { RemoteDeps, Store } from '../context.js'
import { errors } from '../errors.js'
import type { HostRuntime } from '../host-runtime.js'
import { isUiUp } from '../remote-proc.js'
import { parseWebLine } from '../remote-web/resolve.js'
import { attachModeOf } from '../settings.js'
import { isLoopbackHost, isPid, messageOf, shellQuote } from '../util.js'

export interface AttachedWebTarget {
  port: number
  token: string
  source: 'url' | 'log'
  /** The remote port as declared by the URL/log line (always equals port). */
  urlHost: string
}

function failAttach(zh: string, en: string, technical: string): never {
  throw errors.attachFailed({ zh, en }, { technical })
}

function attachLogPath(runtime: HostRuntime): string {
  const raw = runtime.entry.attach?.logPath ?? ''
  const home = typeof runtime.facts?.home === 'string' ? runtime.facts.home.replace(/\/$/, '') : ''
  if (raw === '~') return home || raw
  if (raw.startsWith('~/')) return home ? `${home}/${raw.slice(2)}` : raw.slice(2)
  return raw
}

export async function resolveAttachWeb(ctx: Store & RemoteDeps, runtime: HostRuntime): Promise<AttachedWebTarget> {
  const mode = attachModeOf(runtime.entry)
  const ssh = runtime.ssh
  if (!ssh || ssh.connected !== true) throw errors.network()
  if (mode === 'url') {
    const configured = runtime.entry.attach?.url
    if (typeof configured !== 'string' || configured.trim() === '') {
      failAttach(
        '附着模式需要远端 DSH 的 launch URL。',
        'Attach mode needs the launch URL of the existing remote DSH.',
        'reason=url-missing',
      )
    }
    let parsed: URL
    try {
      parsed = new URL(configured)
    } catch {
      failAttach('附着的 launch URL 格式不合法。', 'The attach launch URL is not valid.', 'reason=url-invalid')
    }
    if (parsed.protocol !== 'http:') {
      failAttach(
        '附着的 launch URL 必须是 http://127.0.0.1 形式。',
        'The attach launch URL must use http:// on loopback.',
        'reason=url-non-http',
      )
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    if (!isLoopbackHost(host)) {
      failAttach(
        '附着的 launch URL 必须指向远端回环地址（127.0.0.1），才能安全地经 SSH 隧道访问。',
        'The attach launch URL must point at the remote loopback address (127.0.0.1) so it can be reached through the SSH tunnel.',
        'reason=url-non-loopback',
      )
    }
    const port = parsed.port ? Number(parsed.port) : 80
    if (!isPid(port) || port > 65535) {
      failAttach(
        '附着的 launch URL 没有合法的端口。',
        'The attach launch URL does not carry a valid port.',
        'reason=url-port',
      )
    }
    let token = runtime.attachToken
    if (!token && ctx.secrets && typeof ctx.secrets.getAttachToken === 'function') {
      token = await ctx.secrets.getAttachToken(runtime.id)
    }
    if (!token) {
      failAttach(
        '附着模式已经保存了 URL，但没有可用的 launch token；请重新填写包含 ?token=... 的 launch URL，或改用远端日志路径模式。',
        'The attach URL is saved but no launch token is available; enter the launch URL again with its ?token=... query, or use the remote log-file mode.',
        'reason=token-missing',
      )
    }
    return { port, token, source: 'url', urlHost: host }
  }
  if (mode === 'log') {
    const raw = runtime.entry.attach?.logPath
    if (typeof raw !== 'string' || raw.trim() === '') {
      failAttach(
        '日志附着模式需要远端日志文件路径。',
        'Log attach mode needs a remote log file path.',
        'reason=logpath-missing',
      )
    }
    const path = attachLogPath(runtime)
    let output = ''
    try {
      const result = await ssh.exec(`grep 'dsh web:' ${shellQuote(path)} 2>/dev/null | tail -n 1 || true`, {
        timeoutMs: 15_000,
      })
      output = String(result?.stdout ?? '')
    } catch (error) {
      failAttach(
        `无法读取远端日志文件 ${path}：${messageOf(error)}`,
        `Could not read the remote log file ${path}: ${messageOf(error)}`,
        `reason=log-read-failed path=${path} cause=${messageOf(error)}`,
      )
    }
    const line = parseWebLine(output)
    if (!line) {
      failAttach(
        `远端日志 ${path} 中没有找到可用的 'dsh web:' 启动地址行。`,
        `No usable 'dsh web:' launch line was found in the remote log ${path}.`,
        `reason=log-line-missing path=${path}`,
      )
    }
    if (!isLoopbackHost(line.host)) {
      failAttach(
        `远端日志里的地址不是回环地址（${line.host}），无法安全地经 SSH 隧道访问。`,
        `The remote log advertised a non-loopback host (${line.host}); it cannot be reached safely through the SSH tunnel.`,
        'reason=log-non-loopback',
      )
    }
    if (!isPid(line.port) || line.port > 65535) {
      failAttach(
        '远端日志里的 dsh web: 行没有合法端口。',
        'The dsh web: line in the remote log has no valid port.',
        'reason=log-port',
      )
    }
    if (!line.token) {
      failAttach(
        `远端日志 ${path} 中的地址不含 launch token，无法完成远端界面鉴权。`,
        `The address in the remote log ${path} carries no launch token, so the remote UI cannot be authenticated.`,
        'reason=token-missing',
      )
    }
    return { port: line.port, token: line.token, source: 'log', urlHost: line.host }
  }
  failAttach(
    '只有 url 或 log 附着模式才能解析已有远端 DSH。',
    'Only url or log attach mode can resolve an existing remote DSH.',
    'reason=not-attach-mode',
  )
}

/** Confirm the remote DSH answers on its remote loopback port before using it. */
export async function verifyAttachReachable(ctx: RemoteDeps, runtime: HostRuntime, port: number): Promise<void> {
  if (!runtime.ssh || runtime.ssh.connected !== true) throw errors.network()
  let status: number | null = null
  try {
    status = await ctx.deps.remoteStatus(runtime.ssh, port, { timeoutSec: 5 })
  } catch {
    status = null
  }
  if (!isUiUp(status)) {
    failAttach(
      `已配置的远端 DSH 地址 127.0.0.1:${port} 没有响应（HTTP ${status ?? '无'}）。`,
      `The configured existing remote DSH at 127.0.0.1:${port} did not respond (HTTP ${status ?? 'none'}).`,
      `reason=remote-unreachable port=${port} status=${status ?? 'none'}`,
    )
  }
}

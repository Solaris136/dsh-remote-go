/** Attach to an already running remote DSH web: resolve its port and launch token from the host's attach URL
 *  (with the token kept in the credential store or memory), the last `dsh web:` line in a configured remote log
 *  file, or the output of a configured remote shell command. Nothing here launches or stops a remote process. */
import { ATTACH_COMMAND_TIMEOUT_MS } from '../constants.js'
import type { RemoteDeps, Store } from '../context.js'
import { errors } from '../errors.js'
import type { HostRuntime } from '../host-runtime.js'
import { isUiUp } from '../remote-proc.js'
import { parseWebLine } from '../remote-web/resolve.js'
import { attachModeOf } from '../settings.js'
import { isLoopbackHost, isPid, messageOf, shellQuote } from '../util.js'
import { parseAttachCommandOutput, runRemoteCommand } from './attach-command.js'

export interface AttachedWebTarget {
  port: number
  token: string
  source: 'url' | 'log' | 'command'
  /** The remote port as declared by the URL/log line (always equals port). */
  urlHost: string
  /** The remote DSH pid when the command output reported one; null for URL/log attach. */
  pid?: number | null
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
  if (mode === 'command') {
    const command = runtime.entry.attach?.command
    if (typeof command !== 'string' || command.trim() === '') {
      failAttach(
        '命令附着模式需要配置远端附着命令。',
        'Command attach mode needs a remote attach command.',
        'reason=command-missing',
      )
    }
    // SSH exec is stdio-only (no TTY): the command cannot prompt, and its output is bounded in time and size.
    const result = await runRemoteCommand(ssh, command, { timeoutMs: ATTACH_COMMAND_TIMEOUT_MS })
    const parsed = parseAttachCommandOutput(result.stdout)
    if (result.timedOut) {
      failAttach(
        `远端附着命令在 ${ATTACH_COMMAND_TIMEOUT_MS / 1000} 秒内没有完成。`,
        `The remote attach command did not finish within ${ATTACH_COMMAND_TIMEOUT_MS / 1000} seconds.`,
        'reason=command-timeout',
      )
    }
    const detail = (!parsed.ok && parsed.reason === 'json-failure' && parsed.detail) || result.detail || 'no output'
    if (result.code !== 0) {
      failAttach(
        `远端附着命令执行失败（退出码 ${result.code ?? '未知'}）：${detail}`,
        `The remote attach command failed (exit code ${result.code ?? 'unknown'}): ${detail}`,
        `reason=command-failed exit=${result.code ?? 'unknown'} detail=${detail}`,
      )
    }
    if (!parsed.ok) {
      if (parsed.reason === 'json-failure') {
        failAttach(
          `远端附着命令报告失败：${parsed.detail ?? 'no detail'}`,
          `The remote attach command reported a failure: ${parsed.detail ?? 'no detail'}`,
          `reason=json-failure detail=${parsed.detail ?? ''}`,
        )
      }
      const messages: Record<string, [string, string]> = {
        'json-url-missing': [
          '远端附着命令的 JSON 输出里没有 url。',
          'The remote attach command JSON output has no url.',
        ],
        'url-missing': [
          '远端附着命令的输出里没有找到可用的远端 DSH 地址。',
          'No usable remote DSH URL was found in the attach command output.',
        ],
        'url-invalid': [
          '远端附着命令输出的地址不是合法的 http(s) URL。',
          'The URL printed by the attach command is not a valid http(s) URL.',
        ],
        'url-non-loopback': [
          '远端附着命令输出的地址必须指向远端回环地址（127.0.0.1 或 localhost），才能安全地经 SSH 隧道访问。',
          'The URL printed by the attach command must point at a remote loopback address (127.0.0.1 or localhost) so it can be reached through the SSH tunnel.',
        ],
        'url-port': [
          '远端附着命令输出的地址没有合法端口。',
          'The URL printed by the attach command does not carry a valid port.',
        ],
        'token-missing': [
          '远端附着命令输出的地址里没有 launch token，无法完成远端界面鉴权。',
          'The URL printed by the attach command carries no launch token, so the remote UI cannot be authenticated.',
        ],
      }
      const pair = messages[parsed.reason] ?? messages['url-missing']
      failAttach(pair[0], pair[1], `reason=${parsed.reason}`)
    }
    // The token only lives in memory and in DSH's credential store (record family attach-token-<hostId>).
    runtime.attachToken = parsed.target.token
    runtime.attachTokenSaved = false
    if (ctx.secrets && typeof ctx.secrets.setAttachToken === 'function') {
      try {
        runtime.attachTokenSaved = await ctx.secrets.setAttachToken(runtime.id, parsed.target.token)
      } catch {
        runtime.attachTokenSaved = false
      }
    }
    return {
      port: parsed.target.port,
      token: parsed.target.token,
      source: 'command',
      urlHost: parsed.target.urlHost,
      pid: parsed.target.pid,
    }
  }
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

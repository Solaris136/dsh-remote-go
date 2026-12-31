/** The HTTP half of the same-origin proxy: view-path resolution, the upstream forward with its 30 s deadline, and the
 * plain-text refusals. Route admission happens in `index.ts`; nothing here re-checks it. */
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { storeCookies } from './cookies.js'
import type { CookieJar } from './cookies.js'
import { remoteOrigin, responseHeaders, upstreamHeaders } from './headers.js'
import type { ProxyTarget } from './headers.js'
import { parseViewPath } from './routes.js'
import { injectUiStateScript } from '../ui-state.js'

/** The Host-process logger this proxy reports through; every method is optional. */
export interface ProxyLogger {
  warn?: (...args: unknown[]) => void
  debug?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
}

/** Everything the two request handlers need from the assembly, injected rather than captured from `createRemoteProxy`'s
 * closure: the assembly owns jars/routes/teardown, a handler only calls these operations, and a test can drive one. */
export interface ProxyRuntime {
  /** Whether the proxy was already torn down (`dispose`). */
  readonly disposed: () => boolean
  readonly logger: ProxyLogger
  /** The local origin, read per request (null before the web server knows it). */
  readonly localOrigin: () => URL | null
  /** The loopback target for one connected host, or null when it is not connected. */
  readonly targetOf: (hostId: string) => ProxyTarget | null
  /** This host's cookie jar, bound to the remote authority behind `target`. */
  readonly jarFor: (hostId: string, target: ProxyTarget) => CookieJar
  /** Called once per failed upstream so the Host can confirm a suspected remote restart. */
  readonly reportUpstreamFailure: (hostId: string) => void
  /** Milliseconds the remote may take to accept and answer. */
  readonly upstreamTimeoutMs: number
  /** The script tag for one host's early UI-state bootstrap, when the assembly provides it. */
  readonly uiStateTag?: (hostId: string) => string
}

const MAX_INJECT_HTML_BYTES = 4 * 1024 * 1024

/** Drop body-describing headers after the HTML was rewritten with the injected bootstrap. */
function rewrittenResponseHeaders(raw: string[], input: { hostId: string; remoteOrigin: string }): string[] {
  const kept = responseHeaders(raw, input)
  const out: string[] = []
  for (let at = 0; at < kept.length; at += 2) {
    const name = String(kept[at]).toLowerCase()
    if (name === 'content-length' || name === 'content-encoding') continue
    out.push(kept[at], kept[at + 1])
  }
  return out
}

/** One status line and a short body: every refusal this proxy answers with. */
function plain(res: ServerResponse, status: number, text: string): void {
  const body = String(text)
  try {
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  } catch {
    // swallow-ok: the client may already have closed the response
  }
}

/** A request's seat: the local origin it may use, or the one refusal both halves render their own way. */
export type Seat = { ok: true; origin: URL } | { ok: false; status: number; text: string }

/** The one check both halves run before anything is proxied: teardown and a ready local origin. DSH's route `auth`
 * admitted the request before the handler ran, so a missing cookie or a cross-site page never reaches this point. */
export function admitSeat(rt: ProxyRuntime): Seat {
  if (rt.disposed()) return { ok: false, status: 503, text: 'proxy disposed' }
  const origin = rt.localOrigin()
  if (origin === null) return { ok: false, status: 503, text: 'local origin is not ready' }
  return { ok: true, origin }
}

/** Create the HTTP handler of one proxy activation. Every request under the view prefix is stripped of the prefix and
 * forwarded to that host's loopback tunnel; a host that is not currently connected is a 404, and DSH's own admission
 * plus the local same-origin fence decide whether the caller may use the seat at all. */
export function createHttpHandler(rt: ProxyRuntime): (req: IncomingMessage, res: ServerResponse) => void {
  return function handle(req: IncomingMessage, res: ServerResponse): void {
    const seat = admitSeat(rt)
    if (seat.ok === false) {
      plain(res, seat.status, seat.text)
      return
    }
    let pathname: string
    let search: string
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      pathname = url.pathname
      search = url.search
    } catch {
      plain(res, 400, 'bad request path')
      return
    }
    const parsed = parseViewPath(pathname)
    if (parsed === null) {
      plain(res, 404, 'unknown remote view')
      return
    }
    const target = rt.targetOf(parsed.hostId)
    if (target === null) {
      plain(res, 404, 'host is not connected')
      return
    }
    const jar = rt.jarFor(parsed.hostId, target)
    const upstreamPath = parsed.path + search
    const headers = upstreamHeaders(req.rawHeaders, {
      target,
      localOrigin: seat.origin.origin,
      path: parsed.path,
      jar,
    })
    let answered = false
    let failed = false
    // The remote is reached over a tunnel; a listener that accepts and never answers used to hang the local request
    // forever. The deadline covers the wait for response headers only — once the response started, an idle stream
    // (SSE, a large asset) is legitimate.
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: target.localPort,
        path: upstreamPath,
        method: req.method,
        headers,
        timeout: rt.upstreamTimeoutMs,
      },
      (response: IncomingMessage) => {
        answered = true
        upstream.setTimeout(0)
        storeCookies(jar, response.headers['set-cookie'])
        const contentType = String(response.headers['content-type'] ?? '')
        const tag = typeof rt.uiStateTag === 'function' ? rt.uiStateTag(parsed.hostId) : ''
        const injectHtml =
          tag !== '' &&
          (req.method ?? '').toUpperCase() === 'GET' &&
          (response.statusCode === 200 || response.statusCode === 203) &&
          /text\/html/i.test(contentType)
        if (injectHtml) {
          const chunks: Buffer[] = []
          let total = 0
          let abandoned = false
          response.on('data', (chunk: Buffer) => {
            if (abandoned) return
            total += chunk.length
            if (total > MAX_INJECT_HTML_BYTES) {
              abandoned = true
              response.destroy()
              plain(res, 502, 'remote UI document is too large')
              return
            }
            chunks.push(Buffer.from(chunk))
          })
          response.once('error', () => {
            if (!abandoned && !res.headersSent) plain(res, 502, 'remote UI is unreachable')
          })
          response.once('end', () => {
            if (abandoned || res.headersSent) return
            try {
              const html = Buffer.concat(chunks).toString('utf8')
              const body = Buffer.from(injectUiStateScript(html, tag), 'utf8')
              res.writeHead(
                response.statusCode ?? 200,
                rewrittenResponseHeaders(response.rawHeaders, {
                  hostId: parsed.hostId,
                  remoteOrigin: remoteOrigin(target),
                }),
              )
              res.once('close', () => response.destroy())
              res.end(body)
            } catch {
              response.destroy()
            }
          })
          return
        }
        try {
          res.writeHead(
            response.statusCode ?? 502,
            responseHeaders(response.rawHeaders, {
              hostId: parsed.hostId,
              remoteOrigin: remoteOrigin(target),
            }),
          )
        } catch {
          response.destroy()
          return
        }
        // A browser that leaves the page mid-load must not keep the tunneled response alive.
        res.once('close', () => response.destroy())
        response.pipe(res)
      },
    )
    /** One failed upstream: report it once and answer 502 (or nothing, when the response has already started). Nothing
     * from the failure reaches the log line: the emitter is request-driven, so CodeQL treats its error as
     * user-controlled (log injection). The loopback port names the host to an operator; the browser sees the 502. */
    const upstreamFailed = (): void => {
      if (failed) return
      failed = true
      rt.logger.debug?.(`[dsh-remote-go] remote proxy upstream 127.0.0.1:${target.localPort} failed`)
      plain(res, 502, 'remote UI is unreachable')
      rt.reportUpstreamFailure(parsed.hostId)
    }
    upstream.on('timeout', () => {
      if (answered) return
      answered = true
      upstream.destroy()
      upstreamFailed()
    })
    upstream.on('error', () => {
      // A failure after the response started is still worth reporting (the Host confirms it with probes); `plain`
      // is a no-op once the headers are out.
      upstreamFailed()
    })
    req.once('aborted', () => upstream.destroy())
    req.pipe(upstream)
  }
}

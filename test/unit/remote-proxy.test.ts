import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { createRemoteProxy } from '../../dist/src/proxy/index.js'
import {
  MAX_COOKIE_VALUE,
  MAX_JAR_COOKIES,
  cookieHeader,
  parseSetCookie,
  storeCookies,
} from '../../dist/src/proxy/cookies.js'
import { filterResponseHead, responseHeaders, safeLocation, upstreamHeaders } from '../../dist/src/proxy/headers.js'
import { parseViewPath, upgradePath } from '../../dist/src/proxy/routes.js'
const LOCAL_ORIGIN = 'http://127.0.0.1:57442'
const LOCAL_AUTHORITY = '127.0.0.1:57442'
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve(server.address().port)
    })
  })
}
function close(server) {
  return new Promise((resolve) => server.close(() => resolve(undefined)))
}
/** Bind and release a port, so the proxy forwards to a loopback listener that is really gone. */
async function deadPort() {
  const probe = net.createServer()
  const port = await listen(probe)
  await close(probe)
  return port
}
/** Flatten header name/value pairs into the raw array the header parser walks. */
const rawHeaders = (pairs) => Object.entries(pairs).flatMap(([name, value]) => [name, value])
/** One HTTP request against the local proxy listener, with browser-shaped headers. */
function request(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: { host: LOCAL_AUTHORITY, ...(options.headers ?? {}) },
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.end(options.body)
    else req.end()
  })
}
/** A local DSH web server stand-in: prefix routes plus exact upgrade routes. */
function fakeWebServer() {
  const routes = new Map()
  const upgrades = new Map()
  return {
    routes,
    upgrades,
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
    registerUpgrade(route) {
      if (upgrades.has(route.path)) throw new Error(`duplicate upgrade ${route.path}`)
      upgrades.set(route.path, route)
      return () => upgrades.delete(route.path)
    },
  }
}
async function startProxy(resolveHost, webServer = fakeWebServer(), options = {}) {
  const proxy = createRemoteProxy({
    webServer,
    getOrigin: () => LOCAL_ORIGIN,
    resolveHost,
    onUpstreamError: options.onUpstreamError,
    logger: { debug() {}, warn() {}, error() {} },
    ...options,
  })
  webServer.register({ kind: 'prefix', path: proxy.routePath, handler: (req, res) => proxy.handle(req, res) })
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    for (const [prefix, route] of webServer.routes) {
      // Mirror the real web server's prefix boundary (exact, or one slash deeper).
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue
      route.handler(req, res)
      return
    }
    res.writeHead(404)
    res.end()
  })
  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    const route = webServer.upgrades.get(pathname)
    if (route === undefined) {
      socket.destroy()
      return
    }
    route.handler(req, socket, head)
  })
  const port = await listen(server)
  return { proxy, server, port, webServer }
}
// One proxied scenario: a fake upstream (http, or `server` for a raw net listener) plus the proxy in front of it.
// `body` gets both; everything is disposed and closed afterwards, including `cleanup` — raw sockets must go first or
// `server.close()` waits forever.
async function withUpstream(spec, body) {
  const upstream =
    spec.server ??
    http.createServer(
      spec.onRequest ??
        ((_req, res) => {
          res.writeHead(200)
          res.end('upstream')
        }),
    )
  if (spec.onUpgrade) upstream.on('upgrade', spec.onUpgrade)
  const upstreamPort = await listen(upstream)
  const resolve = spec.resolve ?? (() => ({ localPort: upstreamPort, remotePort: upstreamPort }))
  const local = await startProxy(resolve, spec.webServer, spec.options)
  try {
    return await body({ local, upstreamPort, request: (path, options) => request(local.port, path, options) })
  } finally {
    spec.cleanup?.()
    local.proxy.dispose()
    await close(local.server)
    if (spec.keepUpstream !== true) await close(upstream)
  }
}
// Open one HTTP/1.1 upgrade against the proxy and resolve with everything the peer sent back. `until` resolves as soon
// as that marker arrives (a streaming handshake); otherwise the socket's close does. Errors are swallowed only where a
// destroyed peer is the expected answer.
function upgradeExchange(port, hostId, options = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${upgradePath(hostId)} HTTP/1.1\r\nHost: ${LOCAL_AUTHORITY}\r\n` +
          'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          (options.headers ?? '') +
          '\r\n',
      )
    })
    const chunks = []
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(options.timeoutMessage ?? 'the upgrade never answered'))
    }, options.timeoutMs ?? 10_000)
    timer.unref?.()
    socket.on('data', (chunk) => {
      chunks.push(Buffer.from(chunk))
      const text = Buffer.concat(chunks).toString('utf8')
      if (options.until !== undefined && text.includes(options.until)) {
        clearTimeout(timer)
        socket.destroy()
        resolve(text)
      }
    })
    socket.on('close', () => {
      clearTimeout(timer)
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    socket.on('error', options.ignoreErrors === true ? () => {} : reject)
    socket.resume()
  })
}

test('parseViewPath accepts exactly one host segment below the view prefix', () => {
  assert.deepEqual(parseViewPath('/dsh-remote-go/remote/h_a/'), { hostId: 'h_a', path: '/' })
  assert.deepEqual(parseViewPath('/dsh-remote-go/remote/h_a/assets/app.js'), {
    hostId: 'h_a',
    path: '/assets/app.js',
  })
  for (const bad of [
    '/dsh-remote-go/api/state',
    '/dsh-remote-go/remote/',
    '/dsh-remote-go/remote/../etc/passwd',
    '/dsh-remote-go/remote/h_a%2F..%2Fb/',
    '/dsh-remote-go/remote/h b/',
    '/dsh-remote-go/remote/h_a',
    '',
  ]) {
    assert.equal(parseViewPath(bad), null, `must refuse ${JSON.stringify(bad)}`)
  }
})

test('the cookie jar honours path, expiry and deletion', () => {
  const jar = new Map()
  storeCookies(jar, [
    'dsh-auth-a=one; Path=/; HttpOnly; SameSite=Strict',
    'scoped=two; Path=/assets',
    'gone=three; Max-Age=0',
    'expired=four; Expires=Thu, 01 Jan 1970 00:00:01 GMT',
  ])
  assert.equal(cookieHeader(jar, '/'), 'dsh-auth-a=one')
  assert.equal(cookieHeader(jar, '/assets/app.js'), 'dsh-auth-a=one; scoped=two')
  assert.equal(cookieHeader(jar, '/apis'), 'dsh-auth-a=one')
  storeCookies(jar, 'dsh-auth-a=; Max-Age=0')
  assert.equal(cookieHeader(jar, '/'), '')
  assert.deepEqual(Object.keys(parseSetCookie('x=1; Path=/; Max-Age=60')), [
    'name',
    'value',
    'path',
    'expiresAt',
    'secure',
  ])
  assert.equal(parseSetCookie('nodots'), null)
})

test('the cookie jar is bounded and never keeps a Secure cookie in its plaintext store', () => {
  const jar = new Map()
  // A `Secure` cookie would be stored and replayed over the plaintext loopback tunnel.
  storeCookies(jar, 'session=secret-value; Path=/; Secure')
  assert.equal(cookieHeader(jar, '/'), '')
  assert.equal(jar.size, 0)
  // Over-long values (and names) are dropped instead of buffered.
  storeCookies(jar, `long=${'a'.repeat(MAX_COOKIE_VALUE + 1)}`)
  assert.equal(jar.size, 0)
  storeCookies(jar, `${'n'.repeat(200)}=x`)
  assert.equal(jar.size, 0)
  // The jar stops at its cap while a known cookie may still be refreshed at the cap.
  for (let index = 0; index < MAX_JAR_COOKIES + 17; index += 1) storeCookies(jar, `c${index}=v${index}; Path=/`)
  assert.equal(jar.size, MAX_JAR_COOKIES)
  assert.equal(cookieHeader(jar, '/').split('; ').length, MAX_JAR_COOKIES)
  storeCookies(jar, 'c0=renewed; Path=/')
  assert.match(cookieHeader(jar, '/'), /c0=renewed/)
  assert.equal(jar.size, MAX_JAR_COOKIES)
})

test('the proxy fence mirrors the local API: same host authority, same Origin, no cross-site', () => {
  const origin = new URL(LOCAL_ORIGIN)
  const headers = responseHeaders(
    rawHeaders({
      'content-type': 'text/html',
      'set-cookie': 'dsh-auth-a=one; Path=/',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'; script-src 'self'",
      location: 'http://127.0.0.1:43210/next?x=1',
      'content-length': '10',
    }),
    { hostId: 'h_a', remoteOrigin: 'http://127.0.0.1:43210' },
  )
  assert.deepEqual(headers, [
    'content-type',
    'text/html',
    'content-security-policy',
    "default-src 'self'; script-src 'self'",
    'location',
    '/dsh-remote-go/remote/h_a/next?x=1',
    'content-length',
    '10',
  ])
})

test('upstreamHeaders forwards only the allowlisted content headers', () => {
  const jar = new Map([['dsh-auth-remote', { value: 'remote-cookie', path: '/', expiresAt: Infinity }]])
  const input = {
    target: { localPort: 5000, remotePort: 43210 },
    localOrigin: 'http://127.0.0.1:57442',
    path: '/',
    jar,
  }
  const raw = rawHeaders({
    accept: 'text/html',
    'accept-encoding': 'gzip, deflate, br',
    'accept-language': 'zh-CN',
    'content-type': 'application/json',
    'content-length': '12',
    range: 'bytes=0-9',
    'if-none-match': '"abc"',
    'if-modified-since': 'Tue, 01 Jan 2030 00:00:00 GMT',
    'cache-control': 'no-cache',
    'user-agent': 'Mozilla/5.0',
    'x-requested-with': 'dsh',
    authorization: 'Bearer local-session-token',
    'x-dsh-remote-go': '1',
    'x-dsh-session': 'local-session',
    forwarded: 'for=203.0.113.9',
    'x-forwarded-for': '203.0.113.9',
    'x-forwarded-host': 'evil.example',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    cookie: 'dsh-auth-local=local-cookie',
    host: '127.0.0.1:57442',
    origin: 'http://127.0.0.1:57442',
    referer: 'http://127.0.0.1:57442/page',
    te: 'trailers',
    connection: 'keep-alive',
  })
  const out = upstreamHeaders(raw, input)
  assert.deepEqual(Object.keys(out).sort(), [
    'accept',
    'accept-encoding',
    'accept-language',
    'cache-control',
    'content-length',
    'content-type',
    'cookie',
    'host',
    'if-modified-since',
    'if-none-match',
    'origin',
    'range',
    'referer',
    'user-agent',
    'x-requested-with',
  ])
  // The local session credential and every hop/authority field never reach the remote host.
  for (const name of [
    'authorization',
    'x-dsh-remote-go',
    'x-dsh-session',
    'forwarded',
    'x-forwarded-for',
    'x-forwarded-host',
    'sec-fetch-site',
    'sec-fetch-mode',
    'te',
    'connection',
  ]) {
    assert.equal(out[name], undefined, `${name} must not be forwarded`)
  }
  assert.equal(out.host, '127.0.0.1:43210')
  assert.equal(out.origin, 'http://127.0.0.1:43210')
  assert.equal(out.referer, 'http://127.0.0.1:43210/page')
  // Only this host's own jar cookie, never the local GUI's cookie.
  assert.equal(out.cookie, 'dsh-auth-remote=remote-cookie')
})

test('only a WebSocket handshake carries the upgrade headers, credentials still excluded', () => {
  const input = {
    target: { localPort: 5000, remotePort: 43210 },
    localOrigin: 'http://127.0.0.1:57442',
    path: '/api/remote.mux',
    jar: new Map(),
  }
  const raw = rawHeaders({
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'sec-websocket-version': '13',
    'sec-websocket-protocol': 'dsh',
    'sec-websocket-extensions': 'permessage-deflate',
    authorization: 'Bearer local-session-token',
    'sec-fetch-mode': 'websocket',
    'x-dsh-remote-go': '1',
  })
  const upgrade = upstreamHeaders(raw, { ...input, preserveUpgrade: true })
  assert.equal(upgrade.connection, 'Upgrade')
  assert.equal(upgrade.upgrade, 'websocket')
  assert.equal(upgrade['sec-websocket-key'], 'dGhlIHNhbXBsZSBub25jZQ==')
  assert.equal(upgrade['sec-websocket-version'], '13')
  assert.equal(upgrade['sec-websocket-protocol'], 'dsh')
  assert.equal(upgrade['sec-websocket-extensions'], 'permessage-deflate')
  for (const name of ['authorization', 'x-dsh-remote-go', 'sec-fetch-mode']) {
    assert.equal(upgrade[name], undefined, `${name} must not be forwarded even on an upgrade`)
  }
  // The same headers on an ordinary request are hop-by-hop and dropped.
  const plainRequest = upstreamHeaders(raw, input)
  for (const name of ['connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version']) {
    assert.equal(plainRequest[name], undefined, `${name} must not be forwarded on a plain request`)
  }
})

test('responseHeaders blocks the browser-policy headers a remote must not set locally', () => {
  const out = responseHeaders(
    rawHeaders({
      'content-type': 'text/html',
      'clear-site-data': '"cookies", "storage"',
      'access-control-allow-origin': '*',
      'access-control-allow-credentials': 'true',
      refresh: '0; url=https://evil.example/',
      'content-location': 'https://evil.example/',
      'report-to': '{"group":"default"}',
      nel: '{"report_to":"default"}',
      'permissions-policy': 'geolocation=()',
      'alt-svc': 'h3=":443"; ma=60',
      'cache-control': 'no-store',
    }),
    { hostId: 'h_a', remoteOrigin: 'http://127.0.0.1:43210' },
  )
  assert.deepEqual(out, ['content-type', 'text/html', 'cache-control', 'no-store'])
})

test('a redirect may only stay on the remote listener', () => {
  const at = { hostId: 'h_a', remoteOrigin: 'http://127.0.0.1:43210' }
  const fold = (value) => responseHeaders(['location', value], at)
  assert.deepEqual(fold('http://127.0.0.1:43210/next?x=1'), ['location', '/dsh-remote-go/remote/h_a/next?x=1'])
  assert.deepEqual(fold('http://127.0.0.1:43210'), ['location', '/dsh-remote-go/remote/h_a/'])
  assert.deepEqual(fold('http://127.0.0.1:43210?token=one'), ['location', '/dsh-remote-go/remote/h_a/?token=one'])
  // Relative references already resolve inside the seat, so they pass through.
  for (const value of ['./', './next', '/assets/app.js', '#frag']) {
    assert.deepEqual(fold(value), ['location', value], `relative ${JSON.stringify(value)} must be kept`)
  }
  // Everything absolute that is not the remote's own listener is dropped, not passed on.
  for (const value of [
    'https://evil.example/',
    '//evil.example/x',
    '\\\\evil.example\\x',
    // A backslash is a slash to the URL parser for http(s): these
    // resolve to `http://evil.example/…`, so they are off-origin.
    '/\\evil.example/x',
    '\\/evil.example',
    '/assets\\..\\evil',
    'http://127.0.0.1:5000/other-port',
    'http://localhost:43210/loopback-alias',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    ' http://evil.example/',
    '',
  ]) {
    assert.deepEqual(fold(value), [], `Location ${JSON.stringify(value)} must be dropped`)
  }
  // A percent-encoded backslash is not a separator and stays a normal relative reference.
  assert.deepEqual(fold('/a%5cb'), ['location', '/a%5cb'])
  assert.equal(safeLocation('rel', {}), 'rel')
  assert.equal(safeLocation('https://evil.example/', {}), null)
})

test('filterResponseHead applies the response policy to a 101 handshake', () => {
  const head = [
    'HTTP/1.1 101 Switching Protocols',
    'upgrade: websocket',
    'connection: Upgrade',
    'sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
    'set-cookie: dsh-auth=stolen; Path=/',
    'clear-site-data: "cookies", "storage"',
    'access-control-allow-origin: *',
    'permissions-policy: geolocation=()',
  ].join('\r\n')
  assert.equal(
    filterResponseHead(head, { hostId: 'h_a', remoteOrigin: 'http://127.0.0.1:43210' }),
    [
      'HTTP/1.1 101 Switching Protocols',
      'upgrade: websocket',
      'connection: Upgrade',
      'sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
    ].join('\r\n') + '\r\n',
  )
  // Anything that is not a status line is not a head this proxy will speak.
  assert.equal(filterResponseHead('nonsense\r\nx: y', {}), '')
})

test('the upgrade forwards a filtered 101 and streams the frames after it', async () => {
  const upgraded = []
  await withUpstream(
    {
      onUpgrade: (_req, socket) => {
        upgraded.push(socket)
        // Keep the server side readable so a peer FIN is processed instead of staying buffered.
        socket.resume()
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            'upgrade: websocket\r\nconnection: Upgrade\r\n' +
            'sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n' +
            'set-cookie: dsh-auth=stolen; Path=/\r\n' +
            'clear-site-data: "cookies"\r\n' +
            'access-control-allow-origin: *\r\n\r\n' +
            'FRAME-AFTER-HEADERS',
        )
      },
      cleanup: () => {
        for (const socket of upgraded) socket.destroy()
      },
    },
    async ({ local }) => {
      local.proxy.sync(['h_a'])
      const received = await upgradeExchange(local.port, 'h_a', {
        until: 'FRAME-AFTER-HEADERS',
        timeoutMs: 5000,
      })
      assert.match(received, /^HTTP\/1\.1 101/)
      assert.match(received, /upgrade: websocket/i)
      assert.match(received, /connection: Upgrade/i)
      assert.match(received, /sec-websocket-accept:/i)
      assert.equal(received.includes('set-cookie'), false, 'a 101 must not install a cookie')
      assert.equal(received.includes('clear-site-data'), false, 'a 101 must not clear local state')
      assert.equal(received.includes('access-control-allow-origin'), false)
      assert.match(received, /FRAME-AFTER-HEADERS/, 'the frames after the head still stream')
    },
  )
})

test('the HTTP proxy strips the prefix, keeps cookies server-side and rewrites authority', async () => {
  const seen = []
  await withUpstream(
    {
      onRequest: (req, res) => {
        seen.push({ url: req.url, headers: req.headers })
        if (req.url.startsWith('/?token=')) {
          res.writeHead(303, {
            location: './',
            'set-cookie': ['dsh-auth-fake=session-value; Path=/; HttpOnly; SameSite=Strict'],
            'content-type': 'text/html',
          })
          res.end('token-consumed')
          return
        }
        if (req.url === '/') {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end(`cookie=${req.headers.cookie ?? ''}`)
          return
        }
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('asset')
      },
    },
    async ({ local, upstreamPort, request: send }) => {
      const first = await send('/dsh-remote-go/remote/h_a/?token=launch-token')
      assert.equal(first.status, 303)
      assert.equal(first.headers.location, './')
      assert.equal(first.headers['set-cookie'], undefined, 'the remote cookie must never reach the browser')
      const second = await send('/dsh-remote-go/remote/h_a/')
      assert.equal(second.status, 200)
      assert.equal(second.body, 'cookie=dsh-auth-fake=session-value')
      const tokenRequest = seen[0]
      assert.equal(tokenRequest.url, '/?token=launch-token')
      assert.equal(tokenRequest.headers.host, `127.0.0.1:${upstreamPort}`)
      // The local GUI's own cookie is never forwarded to the remote.
      assert.equal(seen[1].headers.cookie, 'dsh-auth-fake=session-value')
      // Remote cookies stay inside the proxy: the browser sees none.
      assert.equal(local.proxy.cookies('h_a'), 'dsh-auth-fake=session-value')
    },
  )
})

test('the proxy reports unknown and disconnected hosts as 404', async () => {
  const hosts = { h_a: null }
  await withUpstream(
    {
      resolve: (id) => hosts[id] ?? null,
      onRequest: (_req, res) => {
        res.writeHead(200)
        res.end('should not be reached')
      },
    },
    async ({ upstreamPort, request: send }) => {
      const unknown = await send('/dsh-remote-go/remote/h_missing/')
      assert.equal(unknown.status, 404)
      const disconnected = await send('/dsh-remote-go/remote/h_a/')
      assert.equal(disconnected.status, 404)
      hosts.h_a = { localPort: upstreamPort, remotePort: upstreamPort }
      const connected = await send('/dsh-remote-go/remote/h_a/')
      assert.equal(connected.status, 200)
      assert.equal(connected.body, 'should not be reached')
    },
  )
})

test('the proxy refuses callers DSH does not admit, over HTTP and the stream upgrade', async () => {
  const reached = []
  const seen = []
  await withUpstream(
    {
      onRequest: (req, res) => {
        // The token exchange is the only HTTP request this test needs: it fills the jar.
        if (req.url.startsWith('/?token=')) {
          res.writeHead(303, {
            location: './',
            'set-cookie': ['dsh-auth-fake=session-value; Path=/; HttpOnly; SameSite=Strict'],
          })
          res.end()
          return
        }
        res.writeHead(200)
        res.end('page')
      },
      onUpgrade: (req, socket) => {
        seen.push(req)
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n' +
            `cookie=${req.headers.cookie ?? ''};host=${req.headers.host}`,
        )
        socket.end()
      },
    },
    async ({ local, upstreamPort, request: send }) => {
      local.proxy.sync(['h_a'])
      assert.equal(local.webServer.upgrades.has(upgradePath('h_a')), true)
      // Warm the jar the same way the first page load does.
      const tokenRequest = await send('/dsh-remote-go/remote/h_a/?token=t')
      assert.equal(tokenRequest.status, 303)
      assert.equal(local.proxy.cookies('h_a'), 'dsh-auth-fake=session-value')

      const received = await upgradeExchange(local.port, 'h_a', {
        headers: 'Origin: http://127.0.0.1:57442\r\n',
      })
      assert.match(received, /HTTP\/1\.1 101/)
      assert.match(received, new RegExp(`host=127\\.0\\.0\\.1:${upstreamPort}`))
      assert.match(received, /cookie=dsh-auth-fake=session-value/)
      assert.equal(seen.length, 1)
      assert.equal(seen[0].url, '/api/remote.mux')
    },
  )
})

test('the cookie jar is bound to the remote authority and resets when the remote moves', async () => {
  const first = http.createServer((req, res) => {
    if (req.url.startsWith('/?token=')) {
      res.writeHead(303, { location: './', 'set-cookie': ['dsh-auth=first-instance; Path=/; HttpOnly'] })
      res.end('token-consumed')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`cookie=${req.headers.cookie ?? ''}`)
  })
  const second = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`cookie=${req.headers.cookie ?? ''}`)
  })
  const firstPort = await listen(first)
  const secondPort = await listen(second)
  const target = { current: { localPort: firstPort, remotePort: firstPort } }
  const local = await startProxy(() => target.current)
  try {
    await request(local.port, '/dsh-remote-go/remote/h_a/?token=one')
    const sameAuthority = await request(local.port, '/dsh-remote-go/remote/h_a/')
    assert.equal(sameAuthority.body, 'cookie=dsh-auth=first-instance')
    // The remote restarted on a new random port: its authority changed, so the old cookie must not be sent or kept.
    target.current = { localPort: secondPort, remotePort: secondPort }
    const afterRestart = await request(local.port, '/dsh-remote-go/remote/h_a/')
    assert.equal(afterRestart.body, 'cookie=')
    assert.equal(local.proxy.cookies('h_a'), '')
    // Dropping the host drops its jar with it.
    local.proxy.sync([])
    assert.equal(local.proxy.cookies('h_a'), '')
  } finally {
    local.proxy.dispose()
    await close(local.server)
    await close(first)
    await close(second)
  }
})

test('a failed upstream reports the fault once per request and still answers 502', async () => {
  const failures = []
  const port = await deadPort()
  const local = await startProxy(() => ({ localPort: port, remotePort: port }), fakeWebServer(), {
    onUpstreamError: (hostId) => failures.push(hostId),
  })
  try {
    const first = await request(local.port, '/dsh-remote-go/remote/h_a/')
    assert.equal(first.status, 502)
    assert.deepEqual(failures, ['h_a'])
    const second = await request(local.port, '/dsh-remote-go/remote/h_a/')
    assert.equal(second.status, 502)
    assert.deepEqual(failures, ['h_a', 'h_a'])

    local.proxy.sync(['h_a'])
    await upgradeExchange(local.port, 'h_a')
    assert.deepEqual(failures, ['h_a', 'h_a', 'h_a'], 'the upgrade failure is reported too')
  } finally {
    local.proxy.dispose()
    await close(local.server)
  }
})

test('a throwing upstream reporter cannot fail the proxied request', async () => {
  const port = await deadPort()
  const local = await startProxy(() => ({ localPort: port, remotePort: port }), fakeWebServer(), {
    onUpstreamError: () => {
      throw new Error('reporter exploded')
    },
  })
  try {
    const response = await request(local.port, '/dsh-remote-go/remote/h_a/')
    assert.equal(response.status, 502)
  } finally {
    local.proxy.dispose()
    await close(local.server)
  }
})

test('the proxy never forwards the local session credential to the remote host', async () => {
  const seen = []
  await withUpstream(
    {
      onRequest: (req, res) => {
        seen.push(req.headers)
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
      },
    },
    async ({ upstreamPort, request: send }) => {
      const response = await send('/dsh-remote-go/remote/h_a/page', {
        headers: {
          accept: 'text/html',
          origin: LOCAL_ORIGIN,
          authorization: 'Bearer local-session-token',
          'x-dsh-remote-go': '1',
          'x-dsh-session': 'local-session',
          'x-forwarded-for': '203.0.113.9',
          forwarded: 'for=203.0.113.9',
          'sec-fetch-site': 'same-origin',
          'x-custom-trace': 'trace-1',
        },
      })
      assert.equal(response.status, 200)
      assert.equal(seen.length, 1)
      const headers = seen[0]
      // The upstream received the request, but not the browser's local credentials or the one-hop routing fields.
      for (const name of [
        'authorization',
        'x-dsh-remote-go',
        'x-dsh-session',
        'x-forwarded-for',
        'forwarded',
        'sec-fetch-site',
        'x-custom-trace',
      ]) {
        assert.equal(headers[name], undefined, `${name} reached the remote host`)
      }
      assert.equal(headers.accept, 'text/html', 'ordinary content headers still work')
      assert.equal(headers.host, `127.0.0.1:${upstreamPort}`)
      assert.equal(headers.origin, `http://127.0.0.1:${upstreamPort}`)
    },
  )
})

test('a hostile remote response cannot clear local cookies or navigate the frame away', async () => {
  await withUpstream(
    {
      onRequest: (req, res) => {
        if (req.url.startsWith('/?token=')) {
          res.writeHead(303, { location: './', 'set-cookie': ['dsh-auth=ok; Path=/'] })
          res.end('token-consumed')
          return
        }
        res.writeHead(302, {
          location: 'https://evil.example/login',
          'clear-site-data': '"cookies", "storage"',
          'access-control-allow-origin': '*',
          'content-location': 'https://evil.example/',
          refresh: '0; url=https://evil.example/',
          'permissions-policy': 'geolocation=()',
          'content-type': 'text/html',
        })
        res.end('redirecting')
      },
    },
    async ({ request: send }) => {
      await send('/dsh-remote-go/remote/h_a/?token=t')
      const redirected = await send('/dsh-remote-go/remote/h_a/')
      assert.equal(redirected.status, 302)
      for (const name of [
        'location',
        'clear-site-data',
        'access-control-allow-origin',
        'content-location',
        'refresh',
        'permissions-policy',
      ]) {
        assert.equal(redirected.headers[name], undefined, `the remote set ${name} on the local origin`)
      }
      assert.equal(redirected.headers['content-type'], 'text/html')
    },
  )
})

test('an upstream that accepts and never answers fails with 502 instead of hanging', async () => {
  const hungSockets = new Set()
  const hung = net.createServer((socket) => {
    hungSockets.add(socket)
    socket.on('close', () => hungSockets.delete(socket))
    // Accept and never answer: the old proxy waited forever.
  })
  await withUpstream(
    {
      server: hung,
      options: { upstreamTimeoutMs: 150 },
      cleanup: () => {
        for (const socket of hungSockets) socket.destroy()
      },
    },
    async ({ local }) => {
      const started = Date.now()
      const response = await request(local.port, '/dsh-remote-go/remote/h_a/')
      assert.equal(response.status, 502)
      assert.ok(Date.now() - started < 10_000, 'the request must not hang on a silent upstream')
    },
  )
})

test('an upgrade upstream that accepts and never answers the handshake is dropped and reported', async () => {
  const hungSockets = new Set()
  const hung = net.createServer((socket) => {
    hungSockets.add(socket)
    socket.on('close', () => hungSockets.delete(socket))
  })
  const failures = []
  await withUpstream(
    {
      server: hung,
      options: { upstreamTimeoutMs: 150, onUpstreamError: (hostId) => failures.push(hostId) },
      cleanup: () => {
        for (const socket of hungSockets) socket.destroy()
      },
    },
    async ({ local }) => {
      local.proxy.sync(['h_a'])
      await upgradeExchange(local.port, 'h_a', {
        ignoreErrors: true,
        timeoutMessage: 'the upgrade socket was never dropped',
      })
      assert.deepEqual(failures, ['h_a'])
    },
  )
})

test('sync keeps one upgrade route per host and drops removed hosts', async () => {
  const local = await startProxy(() => null)
  try {
    local.proxy.sync(['h_a', 'h_b'])
    assert.equal(local.webServer.upgrades.size, 2)
    assert.equal(local.webServer.upgrades.has(upgradePath('h_a')), true)
    assert.equal(local.webServer.upgrades.has(upgradePath('h_b')), true)
    local.proxy.sync(['h_b'])
    assert.equal(local.webServer.upgrades.size, 1)
    assert.equal(local.webServer.upgrades.has(upgradePath('h_a')), false)
    local.proxy.dispose()
    assert.equal(local.webServer.upgrades.size, 0)
  } finally {
    await close(local.server)
  }
})

test('an upgrade whose target no URL can parse is dropped instead of throwing', async () => {
  const local = await startProxy(() => ({ localPort: 1, remotePort: 1 }))
  try {
    let destroyed = false
    const socket = {
      destroy() {
        destroyed = true
      },
    }
    // Absolute-form garbage: `new URL` throws on it, and that would escape into the web server's upgrade dispatch.
    local.proxy.handleUpgrade(
      'h_a',
      { url: 'http://[', headers: { host: LOCAL_AUTHORITY }, rawHeaders: [] },
      socket,
      null,
    )
    assert.equal(destroyed, true)
  } finally {
    local.proxy.dispose()
    await close(local.server)
  }
})

test('the proxy injects the per-host UI-state bootstrap before the app script in HTML documents only', async () => {
  const html =
    '<!doctype html><html><head><title>DSH</title></head><body><script src="/assets/app.js"></script></body></html>'
  await withUpstream(
    {
      options: {
        uiStateTag: (id) => '<script src="/dsh-remote-go/api/hosts/' + id + '/ui-state.js"></script>',
      },
      onRequest: (req, res) => {
        if (req.url === '/' || req.url === '/?token=abc') {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': Buffer.byteLength(html),
          })
          res.end(html)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      },
    },
    async ({ request: send }) => {
      const a = await send('/dsh-remote-go/remote/h_a/')
      assert.equal(a.status, 200)
      const tagA = '<script src="/dsh-remote-go/api/hosts/h_a/ui-state.js"></script>'
      assert.ok(a.body.includes(tagA))
      assert.ok(a.body.indexOf(tagA) < a.body.indexOf('/assets/app.js'))
      assert.equal(a.headers['content-length'], undefined, 'the rewritten document is re-framed')
      assert.equal(a.headers['content-encoding'], undefined)
      const b = await send('/dsh-remote-go/remote/h_b/')
      assert.ok(b.body.includes('/dsh-remote-go/api/hosts/h_b/ui-state.js'))
      assert.ok(!b.body.includes('/hosts/h_a/'))
      const json = await send('/dsh-remote-go/remote/h_a/api/state')
      assert.equal(json.body, '{"ok":true}')
      assert.ok(!json.body.includes('ui-state.js'))
    },
  )
})

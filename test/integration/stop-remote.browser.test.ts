import test from 'node:test'
import assert from 'node:assert/strict'
import { assertNoPageErrors, collectPageErrors, openBrowserPage, serveHarness } from '../helpers/browser.ts'
import { resolveBrowser, skipOrFail, waitFor } from './harness-support.ts'

/** The host the stubbed Host API reports: one connected remote DSH. */
const HOST = {
  id: 'h_a',
  name: 'Test remote',
  address: 'test-host',
  addressMasked: 'test-host',
  authType: 'key',
  authKeyPath: null,
  passwordSaved: false,
  passwordStorageAvailable: false,
  jumpHost: null,
  status: 'connected',
  phase: 'ready',
  progress: null,
  error: null,
  warning: null,
  conflict: null,
  fingerprint: null,
  logs: [],
  remote: {
    version: '0.2.2-rc.3',
    uiReady: true,
    localPort: 45123,
    port: 38123,
    pid: 1234,
    dshHome: '/home/test/.dsh',
    profile: 'web',
    bootstrapLevel: 'npx',
    nodeVersion: '24.9.0',
    nodeSource: 'managed',
    startedAt: '2026-11-16T00:00:00.000Z',
    viewRev: 1,
  },
  keepAlive: 'keep',
  idleMinutes: 15,
  autoReconnect: true,
  hostKeyPolicy: 'first-use',
  targetVersion: '0.2.2-rc.3',
  versionParity: {
    status: 'same',
    local: '0.2.2-rc.3',
    remote: '0.2.2-rc.3',
    same: true,
    message: { zh: '', en: '' },
  },
  lastOpenedAt: null,
  createdAt: '2026-11-16T00:00:00.000Z',
  updatedAt: '2026-11-16T00:00:00.000Z',
}

/**
 * A page that mounts the real card list over a stubbed Host API, so a real browser can click the destructive action end
 * to end: card -> confirmation -> POST -> progress -> disconnected. */
function stopHarness() {
  return `<!doctype html>
<html lang="zh">
  <head><meta charset="utf-8" /><title>stop-remote harness</title></head>
  <body>
    <div id="mount"></div>
    <script>
      window.__state = {
        hostVersion: '0.2.2-rc.3',
        targetVersion: '0.2.2-rc.3',
        activeHostId: null,
        firstRun: false,
        settings: {},
        hosts: [${JSON.stringify(HOST)}],
      }
      window.__stopCalls = []
      window.__resolveStop = null
      const jsonResponse = (payload) => ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
          return payload
        },
      })
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        if (url === '/dsh-remote-go/api/state') return Promise.resolve(jsonResponse({ ok: true, state: window.__state }))
        if (url === '/dsh-remote-go/api/hosts/h_a/stop-remote') {
          window.__stopCalls.push({ url, init })
          // The Host reports the one-shot action through /state; the card must show it.
          window.__paint(
            window.__state.hosts.map((host) =>
              host.id === 'h_a'
                ? {
                    ...host,
                    status: 'connecting',
                    phase: 'start',
                    progress: { code: 'stopping-remote', params: { pid: 1234, port: 38123 } },
                    remote: { ...host.remote, uiReady: false, localPort: null },
                  }
                : host,
            ),
          )
          return new Promise((resolve) => {
            window.__resolveStop = () => resolve(jsonResponse({ ok: true, pid: 1234 }))
          })
        }
        return Promise.reject(new Error('unexpected fetch: ' + url))
      }
      window.EventSource = class {
        addEventListener() {}
        close() {}
      }
    </script>
    <script src="/react.js"></script>
    <script>window.__ModuleLoader__ = { load(declaration) { window.__declaration = declaration } }</script>
    <script src="/client.js"></script>
    <script>
      (() => {
        const plugin = window.__declaration.factory(() => window.React)
        window.__plugin = plugin
        const root = window.ReactDOM.createRoot(document.getElementById('mount'))
        window.__paint = (hosts) => {
          window.__state = { ...window.__state, hosts }
          root.render(
            window.React.createElement(plugin.components.ManageWindow, {
              // The management window owns the confirmation, as a sibling of its Modal (issue #98). No translator is
              // passed: the component falls back to the plugin's own dictionaries.
              localeId: 'zh',
              open: true,
              view: 'list',
              host: null,
              state: window.__state,
              loading: false,
              error: null,
              onClose: () => {},
              onShowList: () => {},
              onAdd: () => {},
              onRefresh: () => {},
              onOpenSettings: () => {},
              onOpenHost: () => {},
              onDisconnectHost: () => {},
              onReconnectHost: () => {},
              onRestartHost: () => {},
              onStopRemoteHost: (host) => plugin.api.stopRemote(host.id),
              onEditHost: () => {},
              onDeleteHost: () => {},
              onDiagnoseHost: () => {},
            }),
          )
        }
        window.__paint(window.__state.hosts)
      })()
    </script>
  </body>
</html>`
}

test('the browser card stops the remote DSH only after a confirmed click', { timeout: 240_000 }, async (t) => {
  const browserPath = resolveBrowser()
  if (!browserPath) {
    skipOrFail(t, 'no Chrome/Edge found: set CHROME_PATH or PUPPETEER_EXECUTABLE_PATH')
    return
  }
  const server = await serveHarness({ '/': stopHarness() })
  const { page, close } = await openBrowserPage(browserPath)
  const errors = collectPageErrors(page)
  try {
    await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    await waitFor(page, () => document.querySelector('[data-testid="host-stop-remote"]') !== null, {
      timeout: 15_000,
    })
    assert.equal(await page.$eval('[data-testid="host-stop-remote"]', (node) => node.textContent.trim()), '关闭')
    assert.equal(
      await page.$eval('[data-testid="host-stop-remote"]', (node) => node.getAttribute('aria-label')),
      '关闭远端 DSH',
      'the short visible label keeps the full accessible name',
    )

    await t.test('the card action asks for confirmation and cancel is non-destructive', async () => {
      await page.click('[data-testid="host-stop-remote"]')
      await waitFor(page, () => document.querySelector('[data-testid="stop-remote-dialog"]') !== null)
      const dialog = await page.$eval('[data-testid="stop-remote-dialog"]', (node) => node.textContent)
      assert.match(dialog, /关闭「Test remote」的远端 DSH？/, 'the confirmation names the host')
      assert.match(dialog, /会停止「Test remote」上的远端 DSH 并断开连接/, 'the body names the consequence')
      assert.match(dialog, /远端正在进行的任务会被终止/)
      assert.equal(await page.evaluate(() => window.__stopCalls.length), 0, 'opening the dialog must not call the API')
      await page.click('[data-testid="stop-remote-cancel"]')
      await waitFor(page, () => document.querySelector('[data-testid="stop-remote-dialog"]') === null)
      assert.equal(await page.evaluate(() => window.__stopCalls.length), 0, 'cancel must not call the API')
      assert.equal(
        await page.$eval('[data-testid="host-stop-remote"]', (node) => node.disabled),
        false,
        'cancel leaves the action available',
      )
    })

    await t.test('confirming posts the stop action and shows its progress', async () => {
      await page.click('[data-testid="host-stop-remote"]')
      await waitFor(page, () => document.querySelector('[data-testid="stop-remote-confirm"]') !== null)
      await page.click('[data-testid="stop-remote-confirm"]')
      await waitFor(page, () => window.__stopCalls.length === 1, { timeout: 10_000 })
      const call = await page.evaluate(() => ({
        url: window.__stopCalls[0].url,
        method: window.__stopCalls[0].init.method,
      }))
      assert.match(call.url, /\/hosts\/h_a\/stop-remote$/)
      assert.equal(call.method, 'POST')
      // While the Host works, the card carries the stopping progress and the action is disabled.
      await waitFor(
        page,
        () =>
          document.querySelector('[data-progress="stopping-remote"]') !== null &&
          document.querySelector('[data-testid="host-stop-remote"]')?.textContent.includes('正在关闭'),
        { timeout: 10_000 },
      )
      assert.equal(
        await page.$eval('[data-testid="host-stop-remote"]', (node) => node.disabled),
        true,
        'the stop action must be disabled while it runs',
      )
      assert.match(await page.$eval('[data-testid="stop-remote-dialog"]', (node) => node.textContent), /正在关闭…/)
      assert.match(await page.$eval('[data-testid="host-card"]', (node) => node.textContent), /正在关闭远端 DSH…/)
    })

    await t.test('the finished stop leaves a disconnected card that can be reconnected', async () => {
      await page.evaluate(() => window.__resolveStop())
      await waitFor(page, () => document.querySelector('[data-testid="stop-remote-dialog"]') === null, {
        timeout: 10_000,
      })
      // The Host's next state frame after the stop: no remote process, still the same host.
      await page.evaluate(() =>
        window.__paint(
          window.__state.hosts.map((host) => ({
            ...host,
            status: 'disconnected',
            phase: null,
            progress: null,
            remote: { ...host.remote, uiReady: false, localPort: null, pid: null },
          })),
        ),
      )
      await waitFor(
        page,
        () =>
          document.querySelector('[data-testid="host-stop-remote"]') === null &&
          document.querySelector('[data-status="disconnected"]') !== null,
        { timeout: 10_000 },
      )
      const card = await page.$eval('[data-testid="host-card"]', (node) => node.textContent)
      assert.match(card, /断线/)
      assert.match(card, /重连/)
      assert.doesNotMatch(card, /关闭/)
    })

    assertNoPageErrors(errors)
  } finally {
    await close().catch(() => {})
    await server.close()
  }
})

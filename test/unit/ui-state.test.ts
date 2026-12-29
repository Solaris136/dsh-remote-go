import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { HostStore, createMemoryMedium } from '../../dist/src/store.js'
import { defaultSettings, sanitizeHostEntry } from '../../dist/src/settings.js'
import {
  injectUiStateScript,
  readStoredUiState,
  sanitizeUiStateEntries,
  uiStateScope,
  webUiStateScript,
  webUiStateScriptTag,
} from '../../dist/src/ui-state.js'
import { FakeTunnel, createHost, makeTestService, waitFor } from '../helpers/fake-remote.ts'

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    get length() {
      return map.size
    },
    key(index) {
      const keys = [...map.keys()]
      return index >= 0 && index < keys.length ? keys[index] : null
    },
    getItem(key) {
      return map.has(String(key)) ? map.get(String(key)) : null
    },
    setItem(key, value) {
      map.set(String(key), String(value))
    },
    removeItem(key) {
      map.delete(String(key))
    },
    clear() {
      map.clear()
    },
  }
}

/** Run one Web-carrier bootstrap script in one frame window, with a fetch spy recording snapshots. */
function runWebBootstrap(hostId, snapshot, storage, calls = []) {
  const sandbox = {
    window: {},
    fetch: (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) })
      return Promise.resolve({ ok: true })
    },
    setTimeout,
    clearTimeout,
    encodeURIComponent,
  }
  sandbox.window.localStorage = storage
  vm.createContext(sandbox)
  vm.runInContext(webUiStateScript(hostId, snapshot), sandbox)
  return { sandbox, win: sandbox.window, calls }
}

const SNAPSHOT_ENTRIES = {
  'dsh.layout.widths': JSON.stringify({ sidebar: 428, rightbar: 610 }),
  'dsh.workspace.view.v5': JSON.stringify({ groupBy: 'workspace', orderBy: 'manual' }),
  'dsh.sessions.current': JSON.stringify({ sessionId: 's_keep' }),
}

test('ui-state sanitizer keeps only bounded DSH preference keys', () => {
  const entries = sanitizeUiStateEntries({
    'dsh.layout.widths': '{"sidebar":428}',
    'dsh-workspace-order': 'manual',
    token: 'secret',
    'local.preference': 'x',
    'dsh.bad\u0000key': 'x',
    'dsh.number': 42,
  })
  assert.deepEqual(entries, {
    'dsh.layout.widths': '{"sidebar":428}',
    'dsh-workspace-order': 'manual',
  })
  assert.equal(sanitizeUiStateEntries(null), null)
  assert.equal(sanitizeUiStateEntries([]), null)
  const tooMany = {}
  for (let index = 0; index < 129; index += 1) tooMany['dsh.key' + index] = 'x'
  assert.throws(() => sanitizeUiStateEntries(tooMany), /too many/)
  const tooLarge = {}
  for (let index = 0; index < 40; index += 1) tooLarge['dsh.big' + index] = 'x'.repeat(8000)
  assert.throws(() => sanitizeUiStateEntries(tooLarge), /too large/)
  assert.equal(readStoredUiState({ version: 2, scope: 's', entries: entries, savedAt: 'x' }), null)
  const read = readStoredUiState({ version: 1, scope: 's', entries: { ...entries, token: 'bad' }, savedAt: 'now' })
  assert.deepEqual(read?.entries, entries)
})

test('remote UI snapshots persist per host, stay isolated by remote/profile scope, and clear with the host', async () => {
  const medium = createMemoryMedium()
  const quiet = { warn() {}, info() {}, debug() {}, error() {} }
  const store = new HostStore({ medium, logger: quiet })
  const a = await store.upsertHost({ name: 'a', address: 'a.example', username: 'me' })
  const b = await store.upsertHost({ name: 'b', address: 'b.example', username: 'me' })
  assert.equal(await store.saveUiState('h_missing', SNAPSHOT_ENTRIES, 'x'), null)
  await store.saveUiState(a.id, SNAPSHOT_ENTRIES, uiStateScope(a, defaultSettings()))
  await store.saveUiState(b.id, { 'dsh.sessions.current': '{"sessionId":"s_b"}' }, uiStateScope(b, defaultSettings()))
  const reloaded = new HostStore({ medium, logger: quiet })
  await reloaded.load()
  assert.deepEqual(reloaded.getUiState(a.id)?.entries, SNAPSHOT_ENTRIES)
  assert.deepEqual(reloaded.getUiState(b.id)?.entries, { 'dsh.sessions.current': '{"sessionId":"s_b"}' })
  assert.notEqual(uiStateScope(a, defaultSettings()), uiStateScope(b, defaultSettings()))
  const otherProfile = { ...defaultSettings(), bootstrap: { profile: 'other' } }
  assert.notEqual(uiStateScope(a, defaultSettings()), uiStateScope(a, otherProfile))
  const attach = sanitizeHostEntry({
    address: 'a.example',
    username: 'me',
    attach: { mode: 'url', url: 'http://127.0.0.1:3080/' },
  })
  assert.notEqual(uiStateScope(a, defaultSettings()), uiStateScope(attach, defaultSettings()))
  await reloaded.removeHost(a.id)
  const afterDelete = new HostStore({ medium, logger: quiet })
  await afterDelete.load()
  assert.equal(afterDelete.getUiState(a.id), null)
  assert.deepEqual(afterDelete.getUiState(b.id)?.entries, { 'dsh.sessions.current': '{"sessionId":"s_b"}' })
})

test('the service exposes snapshots across a restart and invalidates them when the remote profile changes', async () => {
  const t = await makeTestService()
  const host = await createHost(t.service, { name: 'state-host', address: 'state.example' })
  const saved = await t.service.saveUiState(host.id, SNAPSHOT_ENTRIES)
  assert.ok(saved)
  assert.deepEqual((await t.service.getUiState(host.id))?.entries, SNAPSHOT_ENTRIES)
  // A second service over the same state medium simulates a local DSH restart.
  const restarted = await makeTestService({ dir: t.dir })
  assert.deepEqual((await restarted.service.getUiState(host.id))?.entries, SNAPSHOT_ENTRIES)
  // The proxy script for the same host carries the restored keys.
  const script = await restarted.service.uiStateScript(host.id)
  assert.ok(script.includes('dsh.layout.widths'))
  assert.ok(script.includes('s_keep'))
  // Changing the remote launch profile makes the old snapshot invisible and a new save starts fresh.
  await t.service.saveSettings({ bootstrap: { profile: 'other' } })
  assert.equal(await t.service.getUiState(host.id), null)
  assert.ok(!(await t.service.uiStateScript(host.id)).includes('dsh.layout.widths'))
  await t.service.saveUiState(host.id, { 'dsh.sessions.current': '{"sessionId":"s_new"}' })
  assert.deepEqual((await t.service.getUiState(host.id))?.entries, {
    'dsh.sessions.current': '{"sessionId":"s_new"}',
  })
  await t.service.removeHost(host.id)
  assert.equal(await t.service.getUiState(host.id), null)
  await assert.rejects(() => t.service.saveUiState(host.id, SNAPSHOT_ENTRIES), /host|主机/)
})

test('the Web bootstrap restores width, sort and session on a new carrier origin and persists later changes', async () => {
  const snapshot = { version: 1, scope: 's', entries: SNAPSHOT_ENTRIES, savedAt: '2026-12-29T00:00:00.000Z' }
  // First origin: the remote page hydrates, changes sort and width, then a save is queued.
  const calls = []
  const firstStorage = memoryStorage()
  const first = runWebBootstrap('h_a', snapshot, firstStorage, calls)
  assert.equal(first.win.__drgStoragePartition, 'h_a')
  assert.equal(first.win.localStorage.getItem('dsh.layout.widths'), SNAPSHOT_ENTRIES['dsh.layout.widths'])
  assert.equal(first.win.localStorage.getItem('dsh.workspace.view.v5'), SNAPSHOT_ENTRIES['dsh.workspace.view.v5'])
  assert.equal(first.win.localStorage.getItem('dsh.sessions.current'), SNAPSHOT_ENTRIES['dsh.sessions.current'])
  assert.equal(firstStorage.getItem('drg:h_a:dsh.sessions.current'), SNAPSHOT_ENTRIES['dsh.sessions.current'])
  assert.equal(firstStorage.getItem('dsh.layout.widths'), null, 'the host stays partitioned under its prefix')
  first.win.localStorage.setItem('dsh.workspace.view.v5', '{"groupBy":"workspace","orderBy":"updated"}')
  first.win.localStorage.setItem('unscoped-preference', 'kept-locally')
  await new Promise((resolve) => setTimeout(resolve, 180))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/dsh-remote-go/api/hosts/h_a/ui-state')
  assert.equal(calls[0].init.method, 'PUT')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.keepalive, true)
  assert.equal(calls[0].init.headers['x-dsh-remote-go'], '1')
  assert.equal(calls[0].body.entries['dsh.workspace.view.v5'], '{"groupBy":"workspace","orderBy":"updated"}')
  assert.equal(calls[0].body.entries['dsh.layout.widths'], SNAPSHOT_ENTRIES['dsh.layout.widths'])
  assert.equal(calls[0].body.entries['unscoped-preference'], undefined)
  // Local DSH restart picks another port, so the iframe origin has empty localStorage: the saved snapshot re-seeds it.
  const secondStorage = memoryStorage()
  const secondCalls = []
  const restored = runWebBootstrap('h_a', { ...snapshot, entries: calls[0].body.entries }, secondStorage, secondCalls)
  assert.equal(restored.win.localStorage.getItem('dsh.layout.widths'), SNAPSHOT_ENTRIES['dsh.layout.widths'])
  assert.equal(
    restored.win.localStorage.getItem('dsh.workspace.view.v5'),
    '{"groupBy":"workspace","orderBy":"updated"}',
  )
  assert.equal(restored.win.localStorage.getItem('dsh.sessions.current'), SNAPSHOT_ENTRIES['dsh.sessions.current'])
  assert.equal(secondStorage.getItem('drg:h_a:dsh.sessions.current'), SNAPSHOT_ENTRIES['dsh.sessions.current'])
})

test('two hosts sharing the Web carrier origin keep separate prefixed snapshots', () => {
  const shared = memoryStorage()
  const snapshotA = { version: 1, scope: 'a', entries: { 'dsh.layout.widths': '{"sidebar":300}' }, savedAt: 'a' }
  const snapshotB = { version: 1, scope: 'b', entries: { 'dsh.layout.widths': '{"sidebar":500}' }, savedAt: 'b' }
  const a = runWebBootstrap('h_a', snapshotA, shared)
  const b = runWebBootstrap('h_b', snapshotB, shared)
  assert.equal(a.win.localStorage.getItem('dsh.layout.widths'), '{"sidebar":300}')
  assert.equal(b.win.localStorage.getItem('dsh.layout.widths'), '{"sidebar":500}')
  assert.equal(shared.getItem('drg:h_a:dsh.layout.widths'), '{"sidebar":300}')
  assert.equal(shared.getItem('drg:h_b:dsh.layout.widths'), '{"sidebar":500}')
  a.win.localStorage.setItem('dsh.layout.widths', '{"sidebar":340}')
  assert.equal(b.win.localStorage.getItem('dsh.layout.widths'), '{"sidebar":500}')
})

test('the script tag lands before the first app script and the tag names the host', () => {
  const tag = webUiStateScriptTag('h_a', null)
  assert.match(tag, /\/dsh-remote-go\/api\/hosts\/h_a\/ui-state\.js/)
  const injected = injectUiStateScript(
    '<!doctype html><html><head><title>DSH</title></head><body><script src="/app.js"></script></body></html>',
    tag,
  )
  assert.ok(injected.indexOf(tag) > injected.indexOf('<head>'))
  assert.ok(injected.indexOf(tag) < injected.indexOf('<script src="/app.js">'))
  const noHead = injectUiStateScript('<body><script src="/app.js"></script></body>', tag)
  assert.ok(noHead.indexOf(tag) < noHead.indexOf('<script src="/app.js">'))
  const script = webUiStateScript('h_a', {
    version: 1,
    scope: 's',
    entries: { 'dsh.evil': '</script><script>alert(1)</script>' },
    savedAt: 's',
  })
  assert.ok(!script.includes('</script><script>'))
})

test('the UI tunnel remembers a stable local port per host and falls back on conflict', async () => {
  const requests = []
  let auto = 53100
  const t = await makeTestService({
    tunnelFactory: async (options) => {
      const listenPort = Number(options.listenPort) || 0
      requests.push({ listenPort, raw: options.listenPort, hasListenHost: options.listenHost })
      return new FakeTunnel(listenPort > 0 ? listenPort : auto++)
    },
  })
  const host = await createHost(t.service, { name: 'stable-port', address: 'stable.example' })
  const other = await createHost(t.service, { name: 'other-port', address: 'other.example' })
  await t.service.connect(host.id, {})
  await waitFor(() => t.service.snapshot().hosts.find((item) => item.id === host.id).status === 'connected', {
    label: 'first connect',
  })
  assert.equal(requests[0].listenPort, 0)
  assert.equal(t.store.getHost(host.id).localPort, 53100)
  assert.equal(t.service.snapshot().hosts.find((item) => item.id === host.id).remote.localPort, 53100)
  // The second host receives its own stable port, not the first host's.
  await t.service.connect(other.id, {})
  await waitFor(() => t.service.snapshot().hosts.find((item) => item.id === other.id).status === 'connected', {
    label: 'second host connect',
  })
  assert.equal(t.store.getHost(other.id).localPort, 53101)
  await t.service.disconnect(host.id, {})
  await t.service.connect(host.id, {})
  await waitFor(() => t.service.snapshot().hosts.find((item) => item.id === host.id).status === 'connected', {
    label: 'reconnect',
  })
  const reconnect = requests.find((item, index) => index > 0 && item.listenPort === 53100)
  assert.ok(reconnect, 'reconnect must request the remembered port')
  assert.equal(reconnect.hasListenHost, '127.0.0.1')
  assert.equal(t.store.getHost(host.id).localPort, 53100)

  const conflictRequests = []
  let conflictAuto = 53200
  const conflict = await makeTestService({
    tunnelFactory: async (options) => {
      const listenPort = Number(options.listenPort) || 0
      conflictRequests.push(listenPort)
      if (listenPort === 53100) {
        const error = new Error('listen EADDRINUSE 127.0.0.1:53100')
        error.code = 'EADDRINUSE'
        throw error
      }
      return new FakeTunnel(listenPort > 0 ? listenPort : conflictAuto++)
    },
  })
  const busy = await createHost(conflict.service, { name: 'busy-port', address: 'busy.example', localPort: 53100 })
  await conflict.service.connect(busy.id, {})
  await waitFor(() => conflict.service.snapshot().hosts[0].status === 'connected', { label: 'conflict fallback' })
  assert.deepEqual(conflictRequests, [53100, 0])
  assert.equal(conflict.store.getHost(busy.id).localPort, 53200)
  assert.equal(conflict.service.snapshot().hosts[0].remote.localPort, 53200)
  await conflict.service.disconnect(busy.id, {})
  await conflict.service.connect(busy.id, {})
  await waitFor(() => conflict.service.snapshot().hosts[0].status === 'connected', { label: 'conflict reconnect' })
  assert.equal(conflictRequests.at(-1), 53200)
  assert.equal(conflict.store.getHost(busy.id).localPort, 53200)
})

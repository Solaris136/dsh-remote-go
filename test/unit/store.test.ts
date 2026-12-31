import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { HostStore, createMemoryMedium, resolveDshHome, resolveStateDir } from '../../dist/src/store.js'
import { createStateMedium } from '../../dist/src/state-medium.js'

const silent = { warn() {}, info() {}, debug() {}, error() {} }
const tempDir = (prefix) => mkdtemp(path.join(tmpdir(), prefix))
const storeOn = (medium, logger = silent) => new HostStore({ medium, logger })

function fakeDomainService(failures = []) {
  const handles = []
  const pending = [...failures]
  let opens = 0
  const service = {
    async open(spec) {
      assert.equal(spec.name, 'dsh_remote_go')
      opens += 1
      if (pending.length > 0) throw pending.shift()
      let value = { hosts: [], settings: null }
      const handle = {
        global: {
          get: () => value,
          set: async (next) => {
            value = structuredClone(next)
          },
        },
        async close() {
          handle.closed = true
        },
        closed: false,
      }
      handles.push(handle)
      return handle
    },
  }
  return { service, handles, opens: () => opens, value: () => handles.at(-1)?.global.get() }
}

test('a fresh store has defaults and no hosts', async () => {
  const store = storeOn(createMemoryMedium())
  await store.load()
  assert.deepEqual(store.listHosts(), [])
  assert.equal(store.getSettings().defaultPort, 22)
  assert.equal(store.getSettings().saveTokens, false)
  assert.equal(store.hostsCorrupt, false)
})

test('upsert persists through the medium and issues its own id', async () => {
  const medium = createMemoryMedium()
  const store = storeOn(medium)
  const created = await store.upsertHost({ name: 'build', address: 'build.example', username: 'me' })
  assert.match(created.id, /^h_[a-z0-9]+$/)
  // A client-chosen id is never adopted: the id keys credential records and proxy routes.
  const forged = await store.upsertHost({ id: 'h_forged', name: 'x', address: 'x.example' })
  assert.notEqual(forged.id, 'h_forged')
  const reloaded = storeOn(medium)
  await reloaded.load()
  assert.equal(reloaded.listHosts().length, 2)
  assert.equal(reloaded.getHost(created.id).name, 'build')
})

test('removeHost deletes only that host and persists the rest', async () => {
  const medium = createMemoryMedium()
  const store = storeOn(medium)
  const a = await store.upsertHost({ name: 'a', address: 'a.example' })
  const b = await store.upsertHost({ name: 'b', address: 'b.example' })
  assert.equal(await store.removeHost(a.id), true)
  assert.equal(await store.removeHost(a.id), false)
  const reloaded = storeOn(medium)
  await reloaded.load()
  assert.deepEqual(
    reloaded.listHosts().map((host) => host.id),
    [b.id],
  )
})

test('saveSettings merges onto the current value, not the defaults', async () => {
  const medium = createMemoryMedium()
  const store = storeOn(medium)
  await store.saveSettings({ autoReconnect: { maxAttempts: 5 } })
  const settings = await store.saveSettings({ autoReconnect: { baseDelayMs: 5000 } })
  assert.equal(settings.autoReconnect.maxAttempts, 5)
  assert.equal(settings.autoReconnect.baseDelayMs, 5000)
  const reloaded = storeOn(medium)
  await reloaded.load()
  assert.equal(reloaded.getSettings().autoReconnect.maxAttempts, 5)
})

test('the storage-domain medium imports the old files once and then reads the domain', async () => {
  const stateDir = await tempDir('dsh-remote-go-domain-')
  try {
    await writeFile(
      path.join(stateDir, 'hosts.json'),
      JSON.stringify([{ id: 'h_1', name: 'legacy', address: 'legacy.example' }]),
    )
    await writeFile(path.join(stateDir, 'settings.json'), JSON.stringify({ defaultPort: 2222 }))
    const fake = fakeDomainService()
    const medium = createStateMedium({ get: () => fake.service, stateDir, logger: silent })
    const first = await medium.read()
    assert.equal(first.corrupt, false)
    assert.equal(first.document.hosts[0].name, 'legacy')
    assert.equal(first.document.settings.defaultPort, 2222)
    // The import wrote the domain document; a second medium over the same domain must not import again.
    const second = createStateMedium({ get: () => fake.service, stateDir, logger: silent })
    const reread = await second.read()
    assert.equal(reread.document.hosts[0].name, 'legacy')
    assert.equal(fake.handles.length, 2, 'each medium opens its own handle')
    second.dispose()
    assert.equal(fake.handles[1].closed, true)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('a corrupt legacy hosts file is reported and does not block the settings import', async () => {
  const stateDir = await tempDir('dsh-remote-go-corrupt-')
  try {
    await writeFile(path.join(stateDir, 'hosts.json'), '{not json')
    await writeFile(path.join(stateDir, 'settings.json'), JSON.stringify({ defaultPort: 2200 }))
    const fake = fakeDomainService()
    const medium = createStateMedium({ get: () => fake.service, stateDir, logger: silent })
    const result = await medium.read()
    assert.equal(result.corrupt, true)
    assert.deepEqual(result.document.hosts, [])
    assert.equal(result.document.settings.defaultPort, 2200)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('a composition without a storage domain keeps working in memory', async () => {
  const store = storeOn(
    createStateMedium({ get: () => undefined, stateDir: path.join(tmpdir(), 'unused'), logger: silent }),
  )
  const created = await store.upsertHost({ name: 'memory', address: 'memory.example' })
  assert.equal(store.getHost(created.id).name, 'memory')
})

test('the storage-domain medium retries an already-open domain within one read and reuses the opened handle', async () => {
  const stateDir = await tempDir('dsh-remote-go-retry-')
  try {
    const alreadyOpen = () => Object.assign(new Error('storage domain is already open'), { code: 'already-open' })
    const fake = fakeDomainService([alreadyOpen(), alreadyOpen()])
    const medium = createStateMedium({ get: () => fake.service, stateDir, logger: silent })
    // The retries happen inside this first call; the empty state dir means there are no legacy files to import.
    const first = await medium.read()
    assert.equal(first.document, null)
    assert.equal(fake.opens(), 3, 'read retried until the domain was free')
    const document = { hosts: [{ id: 'h_1', name: 'retry', address: 'retry.example' }], settings: null, uiState: {} }
    await medium.write(document)
    assert.equal(fake.opens(), 3, 'write reuses the handle a successful open produced')
    assert.deepEqual(fake.value(), document)
    assert.deepEqual((await medium.read()).document, document)
    medium.dispose()
    assert.equal(fake.handles[0].closed, true)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('the storage-domain medium retries already-open within a write', async () => {
  const stateDir = await tempDir('dsh-remote-go-write-retry-')
  try {
    const alreadyOpen = Object.assign(new Error('storage domain is already open'), { code: 'already-open' })
    const fake = fakeDomainService([alreadyOpen])
    const medium = createStateMedium({ get: () => fake.service, stateDir, logger: silent })
    const document = { hosts: [], settings: { defaultPort: 2222 }, uiState: {} }
    await medium.write(document)
    assert.equal(fake.opens(), 2, 'write retried inside the same call')
    assert.deepEqual(fake.value(), document)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('a non-already-open failure is not latched and the next write succeeds', async () => {
  const stateDir = await tempDir('dsh-remote-go-unlatched-')
  try {
    const fake = fakeDomainService([new Error('storage backend exploded')])
    const medium = createStateMedium({ get: () => fake.service, stateDir, logger: silent })
    const first = { hosts: [], settings: { defaultPort: 2200 }, uiState: {} }
    await assert.rejects(medium.write(first), /the DSH storage domain is unavailable/)
    assert.equal(fake.opens(), 1, 'a plain error is not retried')
    assert.equal(fake.handles.length, 0)
    // The failed open was not cached: the next call tries again and succeeds.
    const second = { hosts: [], settings: { defaultPort: 2201 }, uiState: {} }
    await medium.write(second)
    assert.equal(fake.opens(), 2, 'the next write opened the domain again')
    assert.deepEqual(fake.value(), second)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('state paths resolve from DSH_HOME or the user home', () => {
  assert.equal(resolveDshHome({ DSH_HOME: ' C:\\dsh ' }), 'C:\\dsh')
  assert.equal(resolveStateDir('C:\\dsh'), path.join('C:\\dsh', 'remote-go'))
  assert.match(resolveDshHome({ USERPROFILE: 'C:\\Users\\me' }), /\.dsh$/)
})

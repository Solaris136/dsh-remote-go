import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost, makeTestService, waitFor } from '../helpers/fake-remote.ts'
const TARGET = '0.2.2-rc.1'
const HOST_HOME = '/home/ubuntu/.dsh'
/** The probe's answer for a live instance the 5 s deadline could not prove (issue #103). */
const staleReply = (overrides = {}) => ({
  state: 'stale',
  instance: {
    pid: 77,
    port: 4000,
    token: 'oldtok',
    url: 'http://127.0.0.1:4000/?token=oldtok',
    version: TARGET,
    profile: 'web',
    dshHome: HOST_HOME,
    origin: 'launch',
    reason: 'unresponsive',
    ...overrides,
  },
})
/** The answer after the patient re-probe: the same pid, now proven. */
const adoptedReply = (overrides = {}) => ({
  state: 'adopted',
  instance: {
    pid: 77,
    port: 4000,
    token: 'oldtok',
    url: 'http://127.0.0.1:4000/?token=oldtok',
    version: TARGET,
    profile: 'web',
    dshHome: HOST_HOME,
    adopted: true,
    origin: 'launch',
    ...overrides,
  },
})
/** A `startWeb` that counts launches and always succeeds. */
const countingStart = (started) => async () => {
  started.push(true)
  return {
    pid: 4242,
    port: 38123,
    token: 'tok_test_123',
    url: 'http://127.0.0.1:38123/?token=tok_test_123',
    logPath: '/tmp/web.log',
    startedAt: new Date().toISOString(),
    rawLine: '',
    profile: 'web',
    dshHome: HOST_HOME,
  }
}
const stopping = (stopped) => async (_ssh, _layout, options) => {
  stopped.push(options?.pid)
  return { ok: true, output: 'STOPPED' }
}

test('a live instance the probe cannot adopt pauses for a decision instead of starting a second one', async () => {
  const started = []
  const adoptCalls = []
  const { service } = await makeTestService({
    adopt: async (_ssh, _layout, options) => {
      adoptCalls.push(options)
      return adoptCalls.length === 1 ? staleReply() : adoptedReply()
    },
    startWeb: countingStart(started),
  })
  const host = await createHost(service)
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'conflict-pending')
  const pending = service.snapshot().hosts[0]
  assert.equal(pending.conflict.kind, 'stale')
  assert.deepEqual(pending.conflict.actions, ['adopt', 'stop', 'cancel'])
  assert.equal(pending.conflict.stale.pid, 77)
  assert.equal(pending.conflict.stale.port, 4000)
  assert.equal(pending.conflict.stale.reason, 'unresponsive')
  assert.equal(pending.conflict.stale.adoptable, true)
  assert.equal(pending.progress.code, 'remote-dsh-stale')
  assert.deepEqual(started, [], 'the pipeline must wait instead of guessing')
  // "Take it over" re-probes with a longer deadline: the same instance is adopted, not replaced.
  await service.confirmConflict(host.id, { action: 'adopt' })
  await waitFor(() => service.snapshot().hosts[0].status === 'connected')
  assert.equal(adoptCalls.length, 2)
  assert.ok(Number(adoptCalls[1].httpTimeoutSec) > 0, 'the patient probe widens the readiness deadline')
  assert.deepEqual(started, [], 'adopting never launches a second instance')
  assert.equal(service.snapshot().hosts[0].remote.pid, 77)
  await service.shutdown()
})

test('cancelling the decision aborts the connect without touching the remote', async () => {
  const started = []
  const stopped = []
  const { service } = await makeTestService({
    adopt: async () => staleReply(),
    startWeb: countingStart(started),
    stopWeb: stopping(stopped),
  })
  const host = await createHost(service)
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'conflict-pending')
  await service.confirmConflict(host.id, { action: 'cancel' })
  await waitFor(() => service.snapshot().hosts[0].status === 'error')
  assert.equal(service.snapshot().hosts[0].error.code, 'remote-dsh-stale')
  assert.deepEqual(stopped, [], 'cancelling must not signal anything')
  assert.deepEqual(started, [], 'cancelling must not start a second instance')
  await service.shutdown()
})

test('terminating the stale instance stops exactly it and then starts a fresh one', async () => {
  const started = []
  const stopped = []
  const { service } = await makeTestService({
    adopt: async () => staleReply(),
    startWeb: countingStart(started),
    stopWeb: stopping(stopped),
  })
  const host = await createHost(service)
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'conflict-pending')
  await service.confirmConflict(host.id, { action: 'stop' })
  await waitFor(() => service.snapshot().hosts[0].status === 'connected')
  assert.deepEqual(stopped, [77])
  assert.equal(started.length, 1)
  assert.equal(service.snapshot().hosts[0].remote.pid, 4242)
  await service.shutdown()
})

test('a stale stop refuses a pid whose /proc identity no longer matches', async () => {
  const started = []
  const stopped = []
  const { service } = await makeTestService({
    adopt: async () => staleReply(),
    startWeb: countingStart(started),
    stopWeb: stopping(stopped),
    processIdentity: async () => ({
      ok: true,
      startTime: 'start-1',
      command: 'node /usr/local/bin/dsh --profile headless',
      dshHome: HOST_HOME,
    }),
  })
  const host = await createHost(service)
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'conflict-pending')
  await service.confirmConflict(host.id, { action: 'stop' })
  await waitFor(() => service.snapshot().hosts[0].status === 'error')
  assert.equal(service.snapshot().hosts[0].error.code, 'remote-dsh-stale')
  assert.deepEqual(stopped, [], 'a pid that no longer runs this profile must never be killed')
  assert.deepEqual(started, [])
  await service.shutdown()
})

test('the answer can be remembered as this host’s stale policy', async () => {
  const stopped = []
  const made = await makeTestService({
    adopt: async () => staleReply(),
    stopWeb: stopping(stopped),
  })
  const { service, store } = made
  const host = await createHost(service)
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'conflict-pending')
  assert.equal(service.snapshot().hosts[0].stalePolicy, 'ask')
  await service.confirmConflict(host.id, { action: 'stop', remember: true })
  await waitFor(() => service.snapshot().hosts[0].status === 'connected')
  assert.equal(service.snapshot().hosts[0].stalePolicy, 'stop')
  assert.equal(store.getHost(host.id).stalePolicy, 'stop')
  await service.shutdown()
})

test('a remembered stale policy answers the next connection without a prompt', async () => {
  const stopped = []
  const started = []
  const { service } = await makeTestService({
    adopt: async () => staleReply(),
    stopWeb: stopping(stopped),
    startWeb: countingStart(started),
  })
  const host = await createHost(service, { stalePolicy: 'stop' })
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'connected')
  assert.deepEqual(stopped, [77], 'the remembered answer is applied without asking')
  assert.equal(started.length, 1)
  await service.shutdown()
})

test('a remembered “take it over” retries the probe and never asks', async () => {
  const adoptCalls = []
  const { service } = await makeTestService({
    adopt: async (_ssh, _layout, options) => {
      adoptCalls.push(options)
      return adoptCalls.length === 1 ? staleReply() : adoptedReply()
    },
  })
  const host = await createHost(service, { stalePolicy: 'adopt' })
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'connected')
  assert.equal(adoptCalls.length, 2)
  assert.equal(service.snapshot().hosts[0].remote.pid, 77)
  await service.shutdown()
})

test('the prompt refuses an action it did not offer', async () => {
  const { service } = await makeTestService({ adopt: async () => staleReply() })
  const host = await createHost(service)
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'conflict-pending')
  // "Keep it alongside" is not offered for an instance that only needs a longer probe.
  await assert.rejects(
    () => service.confirmConflict(host.id, { action: 'alongside' }),
    (error) => error.code === 'invalid-input',
  )
  assert.equal(service.snapshot().hosts[0].status, 'conflict-pending')
  await service.confirmConflict(host.id, { action: 'cancel' })
  await waitFor(() => service.snapshot().hosts[0].status === 'error')
  await service.shutdown()
})

test('a slow tunnel probe is classified as remote-ui-slow instead of internal', async () => {
  const { service } = await makeTestService({
    exchange: async () => {
      throw new Error('local tunnel probe timed out')
    },
  })
  const host = await createHost(service)
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'error')
  const failed = service.snapshot().hosts[0]
  assert.equal(failed.error.code, 'remote-ui-slow')
  // The real cause stays readable in the technical detail, not only as `internal`.
  assert.match(failed.error.technical, /local tunnel probe timed out|timeout=/)
  await service.shutdown()
})

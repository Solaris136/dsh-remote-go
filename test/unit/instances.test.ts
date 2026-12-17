import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildInstanceScanCommand,
  parseInstanceScanOutput,
  recordMatchesProcess,
  scanLiveInstances,
} from '../../dist/src/remote-web/instances.js'
import {
  buildRegistryReadCommand,
  buildWriteRegistryScript,
  clearRunRegistry,
  parseRegistryBundle,
  parseRunRegistry,
  parseRunRegistryList,
  readRunRegistries,
  readRunRegistry,
  sortRunRegistryRecords,
  writeRunRegistry,
} from '../../dist/src/remote-web/registry.js'
import { buildStartScript } from '../../dist/src/remote-web/start.js'
import { stopRemoteWeb } from '../../dist/src/remote-web/stop.js'
import { remoteLayout } from '../../dist/src/layout.js'
import {
  classifyOrphanCandidates,
  cleanupOrphanInstances,
  listOrphanCandidates,
  normalizeCleanupPids,
  protectedInstancePids,
  publicOrphanCandidate,
} from '../../dist/src/connect/orphans.js'
import { createHost, makeTestService, waitFor } from '../helpers/fake-remote.ts'

const LAYOUT = remoteLayout('/home/ubuntu')
const HOST = '/home/ubuntu/.dsh'
const ok = (stdout) => ({ code: 0, stdout, stderr: '' })
const FAILED = { code: 1, stdout: '', stderr: 'failed' }
const record = (pid, overrides = {}) => ({
  pid,
  port: 38000 + pid,
  token: 'tok_' + pid,
  startedAt: new Date(1700000000000 + pid * 1000).toISOString(),
  startTime: '10000',
  profile: 'web',
  version: '0.4.0',
  dshHome: HOST,
  launch: 'browser-carrier-v1',
  origin: 'launch',
  ...overrides,
})
function bundle(records, legacy = null) {
  let out = legacy === null ? '' : JSON.stringify(legacy) + '\n'
  out += '@@INSTANCES\n'
  for (const item of records) {
    out += '@@RUN:' + LAYOUT.instancesDir + '/' + item.pid + '.json\n'
    out += JSON.stringify(item) + '\n@@END\n'
  }
  return out
}
function scanBlock(fields) {
  const input = {
    pid: 201,
    start: '10000',
    owned: '1',
    home: HOST,
    rss: '204800',
    utime: '30',
    stime: '20',
    clk: '100',
    boot: '1700000000',
    now: '1700000200',
    cmd: 'node /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js web --profile web',
    ...fields,
  }
  return [
    '@@INSTANCE',
    'PID:' + input.pid,
    'START:' + input.start,
    'OWNED:' + input.owned,
    'HOME:' + input.home,
    'RSS:' + input.rss,
    'UTIME:' + input.utime,
    'STIME:' + input.stime,
    'CLK:' + input.clk,
    'BOOT:' + input.boot,
    'NOW:' + input.now,
    'CMD:' + input.cmd,
    '',
  ].join('\n')
}
function listenAnswer(port, inode) {
  const hex = port.toString(16).toUpperCase().padStart(4, '0')
  return ok('INODE:' + inode + '\nLISTEN:0100007F:' + hex + ':' + inode + '\n')
}

test('registry paths use run/instances/<pid>.json and keep the legacy read compatible', () => {
  const readCommand = buildRegistryReadCommand(LAYOUT)
  assert.ok(readCommand.startsWith("cat '/home/ubuntu/.dsh/remote-go/run/web.json'"))
  assert.match(readCommand, /@@INSTANCES/)
  assert.ok(readCommand.includes("'/home/ubuntu/.dsh/remote-go/run/instances'/*.json"))
  const write = buildWriteRegistryScript(LAYOUT, record(4242))
  assert.match(write, /DIR='\/home\/ubuntu\/\.dsh\/remote-go\/run\/instances'/)
  assert.match(write, /RUN="\$DIR\/4242\.json"/)
  assert.match(write, /TMP="\$RUN\.tmp\.\$\$"/)
  assert.match(write, /\[ ! -f "\$DIR\/\$OLD_PID\.json" \]/)
  const start = buildStartScript('true', LAYOUT, { version: '0.4.0', profile: 'web' })
  assert.match(start, /RUN="\$DIR\/\$PID\.json"/)
  assert.match(start, /"startTime":"%s"/)
  assert.match(start, /"origin":"launch"/)
})

test('registry parser accepts a single object, arrays and a mixed legacy/instances bundle', () => {
  assert.equal(parseRunRegistry(JSON.stringify(record(1))).pid, 1)
  assert.equal(parseRunRegistryList(JSON.stringify([record(1), record(2)])).length, 2)
  const truncated = JSON.stringify(record(42)).slice(0, 70)
  assert.equal(parseRunRegistryList(truncated)[0].pid, 42)
  const mixed = bundle([record(20), record(30, { startedAt: new Date(1800000000000).toISOString() })], record(10))
  const records = parseRegistryBundle(mixed)
  assert.deepEqual(
    records.map((item) => item.pid),
    [20, 30, 10],
  )
  const deduped = parseRegistryBundle(bundle([record(20)], record(20)))
  assert.deepEqual(
    deduped.map((item) => item.pid),
    [20],
  )
  const sorted = sortRunRegistryRecords(records)
  assert.equal(sorted[0].pid, 30)
  assert.equal(parseRegistryBundle('not json')[0], undefined)
  assert.deepEqual(parseRunRegistryList('[]'), [])
  const arrayFile = '@@INSTANCES\n@@RUN:/x/1.json\n' + JSON.stringify([record(1), record(2)]) + '\n@@END\n'
  assert.deepEqual(
    parseRegistryBundle(arrayFile).map((item) => item.pid),
    [1, 2],
  )
})

test('readRunRegistries returns every instance newest-first and readRunRegistry picks the newest', async () => {
  const ssh = {
    async exec() {
      return ok(bundle([record(101), record(202, { startedAt: new Date(1900000000000).toISOString() })], record(55)))
    },
  }
  const records = await readRunRegistries(ssh, LAYOUT)
  assert.deepEqual(
    records.map((item) => item.pid),
    [202, 101, 55],
  )
  assert.equal((await readRunRegistry(ssh, LAYOUT)).pid, 202)
  const throwing = {
    async exec() {
      throw new Error('offline')
    },
  }
  assert.deepEqual(await readRunRegistries(throwing, LAYOUT), [])
  assert.equal(await readRunRegistry(throwing, LAYOUT), null)
})

test('write and clear scripts target only their own per-pid record and report failures', async () => {
  const calls = []
  const ssh = {
    async exec(command) {
      calls.push(command)
      return ok('REGISTRY-WRITTEN\nCLEARED\n')
    },
  }
  assert.equal((await writeRunRegistry(ssh, LAYOUT, record(4242))).ok, true)
  assert.equal((await writeRunRegistry(ssh, LAYOUT, { pid: 0 })).ok, false)
  assert.equal((await clearRunRegistry(ssh, LAYOUT, 4242)).ok, true)
  assert.equal((await clearRunRegistry(ssh, LAYOUT)).ok, true)
  assert.match(calls[2], /rm -f '\/home\/ubuntu\/\.dsh\/remote-go\/run\/instances'\/"\$PID\.json"/)
  assert.match(calls[2], /REC_PID/)
  const failing = {
    async exec() {
      throw new Error('no shell')
    },
  }
  assert.equal((await writeRunRegistry(failing, LAYOUT, record(1))).ok, false)
  assert.equal((await clearRunRegistry(failing, LAYOUT, 1)).ok, false)
})

test('stop script checks the expected kernel start time before signalling and removes only own record', async () => {
  const calls = []
  const ssh = {
    async exec(command) {
      calls.push(command)
      return { code: 7, stdout: 'IDENTITY-CHANGED:4242\n', stderr: '' }
    },
  }
  const result = await stopRemoteWeb(ssh, LAYOUT, { pid: 4242, expectedStartTime: '12345' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'identity-changed')
  assert.match(calls[0], /EXPECTED='12345'/)
  assert.match(calls[0], /\/proc\/\$PID\/stat/)
  assert.ok(calls[0].indexOf('IDENTITY-CHANGED:$PID') < calls[0].indexOf('kill -TERM'))
})

test('parseInstanceScanOutput derives start time, CPU and RSS from /proc fields', () => {
  const text =
    scanBlock({ pid: 201 }) +
    scanBlock({ pid: 202, start: '15000', owned: '', rss: '0', utime: '0', stime: '0', cmd: 'x:y --profile web' }) +
    '@@INSTANCE\nPID:bad\nSTART:1\n' +
    'garbage'
  const parsed = parseInstanceScanOutput(text)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].pid, 201)
  assert.equal(parsed[0].startedAt, new Date(1700000100000).toISOString())
  assert.equal(parsed[0].cpuPercent, 0.5)
  assert.equal(parsed[0].rssKb, 204800)
  assert.equal(parsed[0].owned, true)
  assert.equal(parsed[1].owned, false)
  assert.equal(parsed[1].dshHome, HOST)
  assert.equal(parsed[1].command, 'x:y --profile web')
  assert.equal(parsed[1].cpuPercent, 0)
  const missing = parseInstanceScanOutput('@@INSTANCE\nPID:7\n')
  assert.deepEqual(missing, [])
  const command = buildInstanceScanCommand(LAYOUT)
  assert.match(command, /DSH_REMOTE_GO_OWNED/)
  assert.ok(command.includes("'/home/ubuntu/.dsh'"))
  assert.match(command, /\/proc\/\[0-9\]\*/)
})

test('recordMatchesProcess prefers kernel start ticks and falls back to wall-clock reuse detection', () => {
  const proc = parseInstanceScanOutput(scanBlock({ pid: 201 }))[0]
  assert.equal(recordMatchesProcess(record(201, { startTime: '10000' }), proc), true)
  assert.equal(recordMatchesProcess(record(201, { startTime: '9999' }), proc), false)
  assert.equal(
    recordMatchesProcess(record(201, { startTime: undefined, startedAt: '2020-01-01T00:00:00.000Z' }), proc),
    false,
    'a process that started long after the record is a reused pid',
  )
  assert.equal(
    recordMatchesProcess(record(201, { startTime: undefined, startedAt: new Date(1700000100000).toISOString() }), proc),
    true,
  )
  const noTimes = { ...record(201, { startTime: undefined, startedAt: undefined }) }
  assert.equal(recordMatchesProcess(noTimes, proc), true)
})

test('scanLiveInstances filters by profile + DSH_HOME and marks reused records without dropping the live process', async () => {
  const ssh = {
    async exec(command) {
      if (command.includes('/proc/[0-9]*')) {
        return ok(
          scanBlock({ pid: 201 }) +
            scanBlock({ pid: 202, cmd: 'node /x/@deepseek-ai/dsh@0.4.0 --profile web --no-open' }) +
            scanBlock({ pid: 203, cmd: 'dsh --profile web --no-open' }) +
            scanBlock({ pid: 204, cmd: 'dsh --profile other --no-open' }) +
            scanBlock({ pid: 205, home: '/srv/other/.dsh' }),
        )
      }
      if (command.startsWith("cat '")) {
        return ok(bundle([record(201, { port: 9091, version: '0.3.9' }), record(202, { startTime: '1' })], null))
      }
      if (command.includes('PID=201')) return listenAnswer(8081, 701)
      if (command.includes('PID=202')) return listenAnswer(8082, 702)
      if (command.includes('PID=203')) return listenAnswer(8083, 703)
      return ok('')
    },
  }
  const scan = await scanLiveInstances(ssh, LAYOUT, 'web')
  assert.equal(scan.ok, true)
  assert.deepEqual(
    scan.instances.map((item) => item.pid),
    [201, 202, 203],
  )
  const first = scan.instances[0]
  assert.equal(first.registered, true)
  assert.equal(first.owned, true)
  assert.equal(first.port, 8081)
  assert.equal(first.version, '0.3.9')
  const second = scan.instances[1]
  assert.equal(second.recordReused, true)
  assert.equal(second.registered, false)
  assert.equal(second.origin, null)
  assert.equal(second.version, '0.4.0')
  const third = scan.instances[2]
  assert.equal(third.owned, true)
  assert.equal(third.registered, false)
  assert.equal(third.port, 8083)
})

test('scanLiveInstances reports exec failure and transport throws as typed outcomes', async () => {
  const failed = await scanLiveInstances(
    {
      async exec() {
        return FAILED
      },
    },
    LAYOUT,
    'web',
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'exec-failed')
  const thrown = await scanLiveInstances(
    {
      async exec() {
        throw new Error('closed')
      },
    },
    LAYOUT,
    'web',
  )
  assert.equal(thrown.ok, false)
  assert.match(thrown.technical, /closed/)
  const brokenRegistry = await scanLiveInstances(
    {
      async exec(command) {
        if (command.includes('/proc/[0-9]*')) return ok(scanBlock({ pid: 201 }))
        throw new Error('registry read failed')
      },
    },
    LAYOUT,
    'web',
  )
  assert.equal(brokenRegistry.ok, true)
})

const liveInstance = (overrides = {}) => ({
  pid: 201,
  startTime: '10000',
  startedAt: new Date(1700000100000).toISOString(),
  owned: true,
  dshHome: HOST,
  command: 'dsh --profile web',
  cpuPercent: 2.5,
  rssKb: 204800,
  profile: 'web',
  registered: false,
  recordReused: false,
  origin: null,
  port: 38123,
  version: '0.4.0',
  ...overrides,
})
const runtimeStub = (overrides = {}) => ({
  remote: { pid: 200 },
  bound: { pid: 207, startTime: '10000', origin: 'reattach' },
  launched: new Map([[200, {}]]),
  alongsidePids: [205],
  ...overrides,
})

test('orphan classification protects current, bound, launched and alongside pids and skips reused or unowned processes', () => {
  const runtime = runtimeStub()
  assert.deepEqual(
    [...protectedInstancePids(runtime)].sort((a, b) => a - b),
    [200, 205, 207],
  )
  assert.deepEqual(
    [...protectedInstancePids(runtimeStub({ remote: { pid: null }, bound: null, launched: null }))],
    [205],
  )
  const instances = [
    liveInstance({ pid: 206 }),
    liveInstance({ pid: 205 }),
    liveInstance({ pid: 204, owned: false, registered: false }),
    liveInstance({ pid: 203, recordReused: true }),
    liveInstance({ pid: 202, owned: false, registered: true, origin: 'reattach' }),
    liveInstance({ pid: 201 }),
    liveInstance({ pid: 200 }),
    liveInstance({ pid: 207 }),
  ]
  const candidates = classifyOrphanCandidates(instances, runtime)
  assert.deepEqual(
    candidates.map((item) => item.pid),
    [201, 202, 206],
  )
  assert.equal(
    candidates.every((item) => item.cleanable === true),
    true,
  )
  const view = publicOrphanCandidate(candidates[0])
  assert.deepEqual(view, {
    pid: 201,
    startedAt: candidates[0].startedAt,
    port: 38123,
    version: '0.4.0',
    cpuPercent: 2.5,
    rssKb: 204800,
    origin: null,
    registered: false,
    owned: true,
  })
})

test('normalizeCleanupPids validates the selection and deduplicates pids', () => {
  assert.deepEqual(normalizeCleanupPids([3, 1, 3, 2]), [3, 1, 2])
  for (const bad of [[], 'x', [0], [-1], [1.5], ['abc'], [null]]) {
    assert.throws(
      () => normalizeCleanupPids(bad),
      (error) => error.code === 'invalid-input',
    )
  }
})

test('listOrphanCandidates needs a live SSH session and surfaces scan failures as coded errors', async () => {
  const runtime = runtimeStub({ ssh: null })
  const deps = {
    scanInstances: async () => ({ ok: true, instances: [] }),
    stopWeb: async () => ({ ok: true, output: '' }),
  }
  await assert.rejects(
    () => listOrphanCandidates(runtime, LAYOUT, 'web', deps),
    (error) => error.code === 'stop-unavailable',
  )
  const offline = runtimeStub({ ssh: { connected: false } })
  await assert.rejects(
    () => listOrphanCandidates(offline, LAYOUT, 'web', deps),
    (error) => error.code === 'stop-unavailable',
  )
  const live = runtimeStub({ ssh: { connected: true } })
  await assert.rejects(
    () =>
      listOrphanCandidates(live, LAYOUT, 'web', {
        ...deps,
        scanInstances: async () => ({ ok: false, reason: 'exec-failed', technical: 'boom' }),
      }),
    (error) => error.code === 'stop-unavailable' && /boom/.test(error.technical ?? ''),
  )
  const good = await listOrphanCandidates(live, LAYOUT, 'web', {
    ...deps,
    scanInstances: async () => ({ ok: true, instances: [liveInstance({ pid: 201 }), liveInstance({ pid: 200 })] }),
  })
  assert.deepEqual(
    good.candidates.map((item) => item.pid),
    [201],
  )
})

test('cleanupOrphanInstances re-scans, signals only fresh candidates with expected start time, and reports per-pid outcomes', async () => {
  const stoppedCalls = []
  let scanCount = 0
  const runtime = runtimeStub({ ssh: { connected: true } })
  const deps = {
    scanInstances: async () => {
      scanCount += 1
      return {
        ok: true,
        instances:
          scanCount === 1
            ? [
                liveInstance({ pid: 201 }),
                liveInstance({ pid: 202 }),
                liveInstance({ pid: 200 }),
                liveInstance({ pid: 203, recordReused: true }),
              ]
            : [liveInstance({ pid: 202 })],
      }
    },
    stopWeb: async (_ssh, _layout, options) => {
      stoppedCalls.push(options)
      return options.pid === 201 ? { ok: true, output: 'STOPPED' } : { ok: false, reason: 'alive', output: 'ALIVE' }
    },
  }
  const result = await cleanupOrphanInstances(runtime, LAYOUT, 'web', [201, 202, 200, 203, 999], deps)
  assert.deepEqual(result.stopped, [201])
  assert.deepEqual(result.failed, [
    { pid: 202, reason: 'alive' },
    { pid: 200, reason: 'not-candidate' },
    { pid: 203, reason: 'not-candidate' },
    { pid: 999, reason: 'not-candidate' },
  ])
  assert.deepEqual(stoppedCalls, [
    { pid: 201, expectedStartTime: '10000' },
    { pid: 202, expectedStartTime: '10000' },
  ])
  assert.deepEqual(
    result.candidates.map((item) => item.pid),
    [202],
  )
  // The follow-up scan failure leaves only the stop outcome, never a thrown cleanup.
  let calls = 0
  const followed = await cleanupOrphanInstances(runtime, LAYOUT, 'web', [201], {
    scanInstances: async () => {
      calls += 1
      return calls === 1
        ? { ok: true, instances: [liveInstance({ pid: 201 })] }
        : { ok: false, reason: 'exec-failed', technical: 'x' }
    },
    stopWeb: async () => ({ ok: true, output: '' }),
  })
  assert.deepEqual(followed.stopped, [201])
  assert.deepEqual(followed.candidates, [])
  const thrown = await cleanupOrphanInstances(runtime, LAYOUT, 'web', [201], {
    scanInstances: async () => ({ ok: true, instances: [liveInstance({ pid: 201 })] }),
    stopWeb: async () => {
      throw new Error('lost link')
    },
  })
  assert.deepEqual(thrown.failed, [{ pid: 201, reason: 'error' }])
})

test('service orphan APIs scan and cleanup through the injected dependencies', async () => {
  const scanned = [liveInstance({ pid: 4242 }), liveInstance({ pid: 777 }), liveInstance({ pid: 888 })]
  const stopCalls = []
  const { service } = await makeTestService({
    scanInstances: async () => ({ ok: true, instances: scanned.slice() }),
    stopWeb: async (_ssh, _layout, options) => {
      stopCalls.push(options)
      const index = scanned.findIndex((item) => item.pid === options.pid)
      if (index >= 0) scanned.splice(index, 1)
      return { ok: true, output: 'STOPPED' }
    },
  })
  const host = await createHost(service)
  await assert.rejects(
    () => service.listOrphans(host.id),
    (error) => error.code === 'stop-unavailable',
  )
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'connected')
  const runtime = service.runtimes.get(host.id)
  runtime.alongsidePids = [888]
  const listed = await service.listOrphans(host.id)
  assert.deepEqual(
    listed.candidates.map((item) => item.pid),
    [777],
  )
  const cleaned = await service.cleanupOrphans(host.id, [777, 4242, 888])
  assert.deepEqual(cleaned.stopped, [777])
  assert.deepEqual(
    cleaned.failed.map((item) => item.pid),
    [4242, 888],
  )
  assert.deepEqual(stopCalls, [{ pid: 777, expectedStartTime: '10000' }])
  await service.shutdown()
})

test('diagnostics adds a live-instances row with the alive count and ports', async () => {
  const { service } = await makeTestService({
    scanInstances: async () => ({
      ok: true,
      instances: [
        liveInstance({ pid: 4242, port: 38123, profile: 'web' }),
        liveInstance({ pid: 777, port: 41234, profile: 'web' }),
      ],
    }),
  })
  const host = await createHost(service)
  await service.connect(host.id)
  await waitFor(() => service.snapshot().hosts[0].status === 'connected')
  const report = await service.diagnose(host.id)
  const row = report.checks.find((check) => check.id === 'live-instances')
  assert.ok(row)
  assert.equal(row.status, 'fail')
  assert.match(row.detail.zh, /存活实例 2 个/)
  assert.match(row.detail.en, /2 live instances/)
  assert.match(row.detail.zh, /4242.*38123/)
  assert.match(row.detail.zh, /777.*41234/)
  await service.shutdown()
})

test('diagnostics live-instances row handles zero instances, one instance and scan failure', async () => {
  for (const [scan, expectedStatus, pattern] of [
    [{ ok: true, instances: [] }, 'pass', /0 live instances/],
    [{ ok: true, instances: [liveInstance({ pid: 4242, port: null })] }, 'pass', /1 live instance.*unknown/],
    [{ ok: false, technical: 'no proc' }, 'unknown', /no proc/],
  ]) {
    const { service } = await makeTestService({ scanInstances: async () => scan })
    const host = await createHost(service)
    await service.connect(host.id)
    await waitFor(() => service.snapshot().hosts[0].status === 'connected')
    const report = await service.diagnose(host.id)
    const row = report.checks.find((check) => check.id === 'live-instances')
    assert.equal(row.status, expectedStatus)
    assert.match(row.detail.en, pattern)
    await service.shutdown()
  }
  const { service } = await makeTestService()
  const host = await createHost(service)
  const report = await service.diagnose(host.id)
  const row = report.checks.find((check) => check.id === 'live-instances')
  assert.equal(row.status, 'unknown')
  await service.shutdown()
})

test('scanLiveInstances groups an npx wrapper and its DSH child by session and sums their CPU/RSS', async () => {
  const child = scanBlock({
    pid: 5001,
    start: '10000',
    owned: '1',
    rss: '1000',
    utime: '10',
    stime: '0',
    cmd: 'node /x/@deepseek-ai/dsh/lib/bin.js web --profile web',
  }).replace('CLK:100\n', 'PGRP:5000\nSESS:5000\nCLK:100\n')
  const wrapper = scanBlock({
    pid: 5000,
    start: '10000',
    owned: '',
    rss: '500',
    utime: '20',
    stime: '0',
    cmd: '/home/ubuntu/.dsh/remote-go/node/v24.9.0/bin/npx -y @deepseek-ai/dsh@0.4.0 --profile web',
  }).replace('CLK:100\n', 'PGRP:5000\nSESS:5000\nCLK:100\n')
  const ssh = {
    async exec(command) {
      if (command.includes('/proc/[0-9]*')) return ok(wrapper + child)
      if (command.startsWith("cat '")) return ok('')
      if (command.includes('PID=5000')) return ok('')
      if (command.includes('PID=5001')) return listenAnswer(8088, 801)
      return ok('')
    },
  }
  const scan = await scanLiveInstances(ssh, LAYOUT, 'web')
  assert.equal(scan.ok, true)
  assert.equal(scan.instances.length, 1, 'the wrapper and its child are one instance')
  const instance = scan.instances[0]
  assert.equal(instance.pid, 5000)
  assert.equal(instance.session, '5000')
  assert.equal(instance.owned, true, 'a managed-node launch is plugin-owned even without the env marker')
  assert.equal(instance.port, 8088)
  assert.equal(instance.rssKb, 1500)
  assert.equal(instance.cpuPercent, 0.3)
  const parsed = parseInstanceScanOutput(child)
  assert.equal(parsed[0].session, '5000')
})

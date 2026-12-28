/* The ownership gate's cross matrix: one record shape judged by all three call sites, so
 * merging the three proofs into `proveOwnership` cannot loosen one of them (e.g. the restart accepting a `bound`
 * record). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { OWNERSHIP_OPTIONS, proveOwnership } from '../../dist/src/connect/ownership.js'
import { remoteLayout } from '../../dist/src/layout.js'
import { createHost, makeTestService } from '../helpers/fake-remote.ts'
import { REPO_ROOT, walkFiles } from '../helpers/source-scan.ts'

const PID = 4242
const REMOTE_HOME = '/home/ubuntu'
const DSH_HOME = '/home/ubuntu/.dsh'
const LAYOUT = remoteLayout(REMOTE_HOME)
const PROFILE = 'web'
const COMMAND = 'node /home/ubuntu/.dsh/remote-go/node/v24.9.0/bin/npx -y @deepseek-ai/dsh@0.2.2-rc.1 --profile web'
const SRC = path.join(REPO_ROOT, 'src')
/** The `/proc` identity a live, matching instance has (what every row starts from). */
const LAUNCHED = { startTime: 'start-4242', command: COMMAND, dshHome: DSH_HOME }
const IDENTITY = { ok: true, ...LAUNCHED }
const identity = (overrides = {}) => ({ ...IDENTITY, ...overrides })
/** The run registry that names that instance. */
const REGISTRY = { pid: PID, port: 38123, profile: PROFILE, dshHome: DSH_HOME, origin: 'launch' }
/** One record shape: what the runtime remembers, and what `/proc` says now. */
const SHAPES = [
  // A process this connection launched itself (a plain connect / restart).
  { name: 'launched', launched: LAUNCHED },
  // A process this connection only took over (a re-attach): display rights, no restart kill right.
  { name: 'bound', bound: { startTime: 'start-4242', origin: 'reattach' } },
  // A process the user chose to keep alongside the managed instance.
  { name: 'alongside', launched: LAUNCHED, alongside: true },
  // The pid was recycled: the kernel start time moved.
  { name: 'pid-reused', launched: { ...LAUNCHED, startTime: '1000' }, identity: identity({ startTime: '9999' }) },
  // The process runs under another DSH home.
  { name: 'dsh-home-mismatch', launched: LAUNCHED, identity: identity({ dshHome: '/srv/other/.dsh' }) },
  // The process runs another profile (its command line says so).
  {
    name: 'profile-mismatch',
    launched: LAUNCHED,
    identity: identity({ command: 'node /opt/dsh/bin.js web --profile other --no-open' }),
  },
  // No record at all: the reason each call site reports for "not mine" is its own wording.
  { name: 'no record' },
]
/* The expected verdict of each call site for each shape; `null` means "authorized". The `no record` row is why
 * `noProofReason` exists: the stop/restart shape keeps `not-launched-by-this-connection` (the `technical: reason=`
 * payload and the restart log line are frozen, DECISIONS H5), the idle
 * policy keeps `not-owned` (`idle-stop.test.js` deep-equals it). */
const EXPECTED = {
  restart: {
    launched: null,
    bound: 'not-launched-by-this-connection',
    alongside: 'kept-alongside',
    'pid-reused': 'pid-reused',
    'dsh-home-mismatch': 'dsh-home-mismatch',
    'profile-mismatch': 'profile-mismatch',
    'no record': 'not-launched-by-this-connection',
  },
  stop: {
    launched: null,
    bound: null,
    alongside: 'kept-alongside',
    'pid-reused': 'pid-reused',
    'dsh-home-mismatch': 'dsh-home-mismatch',
    'profile-mismatch': 'profile-mismatch',
    'no record': 'not-launched-by-this-connection',
  },
  idle: {
    launched: null,
    bound: null,
    // The idle policy never points at an alongside pid, so the refusal is a no-op there; every caller passes it anyway.
    alongside: 'kept-alongside',
    'pid-reused': 'pid-reused',
    'dsh-home-mismatch': 'dsh-home-mismatch',
    'profile-mismatch': 'profile-mismatch',
    'no record': 'not-owned',
  },
}
/** Run one row: the real service context, a real runtime, the call site's own option set. */
async function verdictFor(callSite, shape, overrides = {}) {
  const { service } = await makeTestService({
    processIdentity: async () => {
      if (overrides.identityThrows === true) throw new Error('the ssh session went away')
      return overrides.identity ?? shape.identity ?? identity()
    },
    readRegistry: async () => (overrides.registry === undefined ? REGISTRY : overrides.registry),
  })
  const host = await createHost(service)
  const runtime = service.runtimes.get(host.id)
  runtime.remote.pid = overrides.remotePid ?? PID
  runtime.remote.profile = PROFILE
  runtime.launched = new Map()
  if (shape.launched) runtime.launched.set(PID, shape.launched)
  runtime.bound = shape.bound ? { pid: PID, ...shape.bound } : null
  runtime.alongsidePids = shape.alongside ? [PID] : []
  try {
    return await proveOwnership(service.ctx, runtime, {
      ...OWNERSHIP_OPTIONS[callSite],
      pid: overrides.pid ?? PID,
      layout: LAYOUT,
      profile: overrides.profile ?? PROFILE,
    })
  } finally {
    await service.shutdown()
  }
}
for (const callSite of Object.keys(EXPECTED)) {
  for (const shape of SHAPES) {
    const expected = EXPECTED[callSite][shape.name]
    test(`${callSite} × ${shape.name} → ${expected ?? 'allowed'}`, async () => {
      const verdict = await verdictFor(callSite, shape)
      if (expected === null) {
        assert.equal(verdict.ok, true, `expected the ${callSite} call site to authorize this pid`)
        assert.equal(verdict.evidence.pid, PID)
        assert.ok(verdict.evidence.identity !== null, 'an authorized verdict carries the identity it proved')
        return
      }
      assert.equal(verdict.ok, false, `expected the ${callSite} call site to refuse this pid`)
      assert.equal(verdict.reason, expected)
    })
  }
}

test('an idle policy with no remembered profile skips the profile check instead of refusing', async () => {
  // `teardownRuntime` keeps `remoteProfile`; an unknown profile mustn't turn "unknown" into a refusal.
  const { service } = await makeTestService({
    processIdentity: async () => identity({ command: 'node /opt/dsh/bin.js web' }),
    readRegistry: async () => REGISTRY,
  })
  const host = await createHost(service)
  const runtime = service.runtimes.get(host.id)
  runtime.remote.pid = PID
  runtime.remote.profile = null
  runtime.remoteProfile = null
  runtime.launched = new Map([[PID, LAUNCHED]])
  const verdict = await proveOwnership(service.ctx, runtime, {
    ...OWNERSHIP_OPTIONS.idle,
    pid: PID,
    layout: LAYOUT,
    profile: '',
  })
  assert.equal(verdict.ok, true)
  await service.shutdown()
})

test('a restart reports not-launched-by-this-connection for a pid kept alongside but never launched', async () => {
  // Both orders refuse, only the reason differs. The restart's pre-merge form (`killAuthorized`) proved the record
  // before reading `alongsidePids`, so "no record" keeps its
  // frozen wording instead of `kept-alongside` (H5, review M-2).
  const verdict = await verdictFor('restart', { alongside: true })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'not-launched-by-this-connection')
})

test('a stop keeps kept-alongside for that same pid kept alongside but never launched', async () => {
  // The stop shape keeps the alongside-first order: the user asked to keep this pid, the fact the stop card explains.
  const verdict = await verdictFor('stop', { alongside: true })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'kept-alongside')
})

test('stop and restart refuse an empty profile, while the idle shape still allows one', async () => {
  // A stop/restart always knows the profile it manages: an empty one is a bug or a corrupted record, and skipping the
  // comparison would authorize any process on the matching home (review L-2); `requireProfile` makes the difference.
  for (const callSite of ['restart', 'stop']) {
    const verdict = await verdictFor(callSite, SHAPES[0], { profile: '' })
    assert.equal(verdict.ok, false, `${callSite} must not authorize an empty profile`)
    assert.equal(verdict.reason, 'profile-mismatch')
  }
  const idle = await verdictFor('idle', SHAPES[0], { profile: '' })
  assert.equal(idle.ok, true, 'the idle timer may have forgotten the profile and must still stop its own pid')
})
/* The reason table in `docs/invariants.md` B1 is the frozen vocabulary of stop cards, restart logs and idle verdicts
 * (DECISIONS H5). This test reaches every literal `OwnershipReason` declares, so a removed or renamed code fails here
 * instead of silently changing a user-facing message. */
test('the gate still answers every OwnershipReason literal, so the frozen table stays real', async () => {
  const reasonFor = async (callSite, shape, overrides) => {
    const verdict = await verdictFor(callSite, shape, overrides)
    assert.equal(verdict.ok, false, 'expected the gate to refuse the constructed pid')
    return verdict.reason
  }
  const refused = {
    'pid-unknown': await reasonFor('stop', SHAPES[0], { pid: 0 }),
    'not-the-bound-instance': await reasonFor('stop', SHAPES[0], { remotePid: 9999 }),
    'kept-alongside': await reasonFor('stop', { launched: SHAPES[0].launched, alongside: true }),
    'not-launched-by-this-connection': await reasonFor('restart', {}),
    'not-owned': await reasonFor('idle', {}),
    'registry-mismatch': await reasonFor('stop', SHAPES[0], { registry: { ...REGISTRY, pid: 7777 } }),
    'identity-unreadable': await reasonFor('stop', SHAPES[0], { identityThrows: true }),
    'identity-missing': await reasonFor('stop', SHAPES[0], { identity: { ok: false, reason: 'missing' } }),
    'identity-<reason>': await reasonFor('stop', SHAPES[0], { identity: { ok: false, reason: 'unreadable' } }),
    'pid-reused': await reasonFor('stop', SHAPES[3]),
    'dsh-home-mismatch': await reasonFor('stop', SHAPES[4]),
    'profile-mismatch': await reasonFor('stop', SHAPES[5]),
  }
  assert.deepEqual(refused, {
    'pid-unknown': 'pid-unknown',
    'not-the-bound-instance': 'not-the-bound-instance',
    'kept-alongside': 'kept-alongside',
    'not-launched-by-this-connection': 'not-launched-by-this-connection',
    'not-owned': 'not-owned',
    'registry-mismatch': 'registry-mismatch',
    'identity-unreadable': 'identity-unreadable',
    'identity-missing': 'identity-missing',
    // The template arm keeps `/proc`'s own suffix; `unreadable` is what a live session produces and collides by design.
    'identity-<reason>': 'identity-unreadable',
    'pid-reused': 'pid-reused',
    'dsh-home-mismatch': 'dsh-home-mismatch',
    'profile-mismatch': 'profile-mismatch',
  })
})

test('only the stop shape reads the run registry', async () => {
  const reads = { restart: 0, stop: 0, idle: 0 }
  for (const callSite of Object.keys(reads)) {
    const { service } = await makeTestService({
      processIdentity: async () => identity(),
      readRegistry: async () => {
        reads[callSite] += 1
        return REGISTRY
      },
    })
    const host = await createHost(service)
    const runtime = service.runtimes.get(host.id)
    runtime.remote.pid = PID
    runtime.launched = new Map([[PID, LAUNCHED]])
    await proveOwnership(service.ctx, runtime, {
      ...OWNERSHIP_OPTIONS[callSite],
      pid: PID,
      layout: LAYOUT,
      profile: PROFILE,
    })
    await service.shutdown()
  }
  // The restart's registry check is the caller's (`runRestart`
  // wants a prompt, not a refusal); idle survives a stale registry.
  assert.deepEqual(reads, { restart: 0, stop: 1, idle: 0 })
})
/* The matrix above proves the *options*; this proves the call sites pass *their own* options. A copy-pasted
 * `OWNERSHIP_OPTIONS.stop` in `restart.ts` would keep every row above green. */
test('each call site passes its own ownership option set', async () => {
  const expected = { 'connect/restart.ts': 'restart', 'connect/stop.ts': 'stop', 'host-lifecycle.ts': 'idle' }
  for (const [file, callSite] of Object.entries(expected)) {
    const source = await readFile(path.join(SRC, file), 'utf8')
    assert.match(
      source,
      new RegExp(`\\.\\.\\.OWNERSHIP_OPTIONS\\.${callSite}\\b`),
      `${file} must pass OWNERSHIP_OPTIONS.${callSite}`,
    )
    assert.match(source, /proveOwnership\(/)
  }
})

test('proveOwnership has exactly one implementation and three call sites', async () => {
  const definers = []
  const importers = []
  const files = await walkFiles(SRC, { extensions: /\.ts$/ })
  for (const file of files) {
    const relative = path.relative(SRC, file).split(path.sep).join('/')
    const source = await readFile(file, 'utf8')
    if (/export async function proveOwnership\s*\(/.test(source)) definers.push(relative)
    if (/import\s*\{[^}]*\bproveOwnership\b[^}]*\}/.test(source)) importers.push(relative)
  }
  assert.deepEqual(definers, ['connect/ownership.ts'], 'the gate must stay one implementation')
  assert.deepEqual(importers.sort(), ['connect/restart.ts', 'connect/stop.ts', 'host-lifecycle.ts'])
  // The three literals this merge must not resurrect (§4.1).
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    for (const gone of ['killAuthorized', 'closeAuthorized', 'proveIdleStopTarget']) {
      assert.equal(source.includes(gone), false, `${path.basename(file)} still names ${gone}`)
    }
  }
})
/** The top-level function that encloses `lineIndex` (0-based): its name and its source range. */
function enclosingFunction(lines, lineIndex) {
  let start = 0
  let name = '(top-level)'
  for (let index = lineIndex; index >= 0; index -= 1) {
    const match = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/.exec(lines[index])
    if (match !== null) {
      start = index
      name = match[1]
      break
    }
  }
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^(?:export\s+)?(?:async\s+)?function\s+/.test(lines[index])) {
      end = index
      break
    }
  }
  return { name, body: lines.slice(start, end).join('\n') }
}
/* The M-3 known gap, frozen (docs/invariants.md B1): five `stopWeb` calls do not pass through `proveOwnership` — the
 * adopt/stale-version stops inside `connectPipeline`, the user-confirmed stale stop in `connect/stale.ts`, teardown's
 * `stopRemote`, and the explicit orphan clean-up (#106) which re-scans `/proc` and passes the expected start time to
 * the stop script. A further ungated call would widen the window in which a reused pid can be killed, so the census is
 * locked here: every call site must be one of the registered functions, and only the known sites may skip the gate. */
test('every stopWeb call site is registered, and only the five known sites skip the ownership gate', async () => {
  const census = new Map()
  for (const file of await walkFiles(SRC, { extensions: /\.ts$/ })) {
    const relative = path.relative(SRC, file).split(path.sep).join('/')
    const lines = (await readFile(file, 'utf8')).split('\n')
    lines.forEach((line, index) => {
      if (!/\.stopWeb\(/.test(line)) return
      const { name, body } = enclosingFunction(lines, index)
      const key = `${relative}:${name}`
      const entry = census.get(key) ?? { calls: 0, gated: /proveOwnership\(/.test(body) }
      entry.calls += 1
      census.set(key, entry)
    })
  }
  const registered = [...census.entries()].sort(([left], [right]) => left.localeCompare(right))
  assert.deepEqual(registered, [
    ['connect/orphans.ts:cleanupOrphanInstances', { calls: 1, gated: false }],
    ['connect/pipeline.ts:connectPipeline', { calls: 2, gated: false }],
    ['connect/restart.ts:runRestart', { calls: 1, gated: true }],
    ['connect/stale.ts:resolveLeftoverInstance', { calls: 1, gated: false }],
    ['connect/stop.ts:runStopRemote', { calls: 1, gated: true }],
    ['host-lifecycle.ts:stopRemoteForIdle', { calls: 1, gated: true }],
    ['host-lifecycle.ts:teardownRuntime', { calls: 1, gated: false }],
  ])
  const ungated = registered.filter(([, entry]) => entry.gated === false)
  assert.deepEqual(
    ungated.map(([key]) => key),
    [
      'connect/orphans.ts:cleanupOrphanInstances',
      'connect/pipeline.ts:connectPipeline',
      'connect/stale.ts:resolveLeftoverInstance',
      'host-lifecycle.ts:teardownRuntime',
    ],
    'the five ungated calls live in exactly these four functions',
  )
  assert.equal(
    ungated.reduce((total, [, entry]) => total + entry.calls, 0),
    5,
    'only the five registered stopWeb calls may skip proveOwnership (security review M-3)',
  )
  assert.deepEqual(
    [...new Set(ungated.map(([key]) => key.split(':')[0]))],
    ['connect/orphans.ts', 'connect/pipeline.ts', 'connect/stale.ts', 'host-lifecycle.ts'],
    'the ungated stopWeb calls exist in exactly these files',
  )
})

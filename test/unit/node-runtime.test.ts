import test from 'node:test'
import assert from 'node:assert/strict'
import {
  NODE_DIST_BASES,
  buildNodeChecksumScript,
  buildNodeInstallScript,
  parseNodeChecksumOutput,
} from '../../dist/src/node/download.js'
import {
  MANAGED_NODE_VERSION_FALLBACK,
  MANAGED_NODE_VERSION_PREFERRED,
  managedNodeVersionFromEngine,
  managedNodeVersionSatisfies,
  selectManagedNodeVersion,
} from '../../dist/src/node-selection.js'
import {
  applyManagedNodeFacts,
  buildNodeScanScript,
  ensureRemoteNode,
  nodeDistArch,
  parseNodeScanOutput,
} from '../../dist/src/node-runtime.js'
import { remoteLayout } from '../../dist/src/layout.js'
import { makeFacts } from '../helpers/fake-remote.ts'
const LAYOUT = remoteLayout('/home/ubuntu')
const SHA = 'a'.repeat(64)
const VERSION = MANAGED_NODE_VERSION_FALLBACK
const FILE = `node-v${VERSION}-linux-x64.tar.gz`
const NODE_DIR = '/home/ubuntu/.dsh/remote-go/node'
const BIN = `${NODE_DIR}/v24.9.0/bin`
const parseChecksum = (line) => parseNodeChecksumOutput(line, { version: VERSION, arch: 'x64' })
const ensure = (ssh) => ensureRemoteNode(ssh, { facts: makeFacts(), layout: LAYOUT })

test('nodeDistArch maps uname values to the official Linux build names', () => {
  assert.equal(nodeDistArch('x86_64'), 'x64')
  assert.equal(nodeDistArch('amd64'), 'x64')
  assert.equal(nodeDistArch('aarch64'), 'arm64')
  assert.equal(nodeDistArch('armv7l'), 'armv7l')
  assert.equal(nodeDistArch('ppc64le'), 'ppc64le')
  assert.equal(nodeDistArch('s390x'), 's390x')
  assert.equal(nodeDistArch('i686'), null)
  assert.equal(nodeDistArch(undefined), null)
})

test('managedNodeVersionFromEngine pins the lower bound of DSH engines.node', () => {
  assert.equal(managedNodeVersionFromEngine('>=24.9.0'), '24.9.0')
  assert.equal(managedNodeVersionFromEngine('^22.12.0'), '22.12.0')
  assert.equal(managedNodeVersionFromEngine('~20.11.1'), '20.11.1')
  assert.equal(managedNodeVersionFromEngine('24.9.0'), '24.9.0')
  assert.equal(managedNodeVersionFromEngine('>=24.9.0 <25'), '24.9.0')
  assert.equal(managedNodeVersionFromEngine('>24.8.0'), '24.8.1')
  assert.equal(managedNodeVersionFromEngine('24'), '24.0.0')
  for (const range of ['', null, undefined, '*', 'latest', 'not-a-range']) {
    assert.equal(managedNodeVersionFromEngine(range), MANAGED_NODE_VERSION_FALLBACK)
  }
})

test('managedNodeVersionSatisfies parses common semver ranges and unions', () => {
  const range = '^24.22.3 || >=26.13.1'
  assert.equal(managedNodeVersionSatisfies('26.15.1', range), true)
  assert.equal(managedNodeVersionSatisfies('26.13.1', range), true)
  assert.equal(managedNodeVersionSatisfies('26.13.0', range), false)
  assert.equal(managedNodeVersionSatisfies('24.22.3', range), true)
  assert.equal(managedNodeVersionSatisfies('24.22.2', range), false)
  assert.equal(managedNodeVersionSatisfies('25.0.0', range), false)
  assert.equal(managedNodeVersionSatisfies('27.0.0', range), true)
  assert.equal(managedNodeVersionSatisfies('26.15.1', '>=26.13.1 <27'), true)
  assert.equal(managedNodeVersionSatisfies('27.0.0', '>=26.13.1 <27'), false)
  assert.equal(managedNodeVersionSatisfies('24.22.4', '>24.22.3 <=24.22.4'), true)
  assert.equal(managedNodeVersionSatisfies('24.22.3', '>24.22.3 <=24.22.4'), false)
  assert.equal(managedNodeVersionSatisfies('26.15.9', '~26.15.1'), true)
  assert.equal(managedNodeVersionSatisfies('26.16.0', '~26.15.1'), false)
  assert.equal(managedNodeVersionSatisfies('24.22.3', '=24.22.3'), true)
  assert.equal(managedNodeVersionSatisfies('24.22.3', 'v24.22.3'), true)
  assert.equal(managedNodeVersionSatisfies('26.15.1', '*'), true)
  assert.equal(managedNodeVersionSatisfies('26.15.1', 'latest'), true)
  assert.equal(managedNodeVersionSatisfies('26.15.1', 'not-a-range'), false)
  assert.equal(managedNodeVersionSatisfies('26.15.1-rc.1', range), false)
  assert.equal(managedNodeVersionSatisfies('0.0.9', '^0.0'), true)
  assert.equal(managedNodeVersionSatisfies('0.1.0', '^0.0'), false)
})

test('selectManagedNodeVersion prefers the newest allowed release and honors an explicit setting', () => {
  const range = '^24.22.3 || >=26.13.1'
  assert.equal(MANAGED_NODE_VERSION_PREFERRED, '26.15.1')
  // A previously installed 24.x is reusable, but the preferred 26.15.1 is installed when allowed.
  assert.equal(selectManagedNodeVersion(range, { installed: ['24.22.3'] }), '26.15.1')
  // With both installed, pick the highest satisfying installed release.
  assert.equal(selectManagedNodeVersion(range, { installed: ['24.22.3', '26.15.1', 'v26.14.0'] }), '26.15.1')
  assert.equal(selectManagedNodeVersion(range, { installed: ['24.22.3', '26.16.0'] }), '26.16.0')
  assert.equal(selectManagedNodeVersion('^24.22.3', { installed: ['24.22.3'] }), '24.22.3')
  assert.equal(selectManagedNodeVersion('>=26.13.1 <26.15.0', { installed: ['26.13.1'] }), '26.13.1')
  assert.equal(selectManagedNodeVersion('*', { preferredVersion: '26.14.0' }), '26.14.0')
  assert.equal(selectManagedNodeVersion('latest', { preferredVersion: '26.14.0' }), '26.14.0')
  // Explicit setting overrides auto selection; latest behaves as auto.
  assert.equal(selectManagedNodeVersion(range, { setting: '24.22.3' }), '24.22.3')
  assert.equal(selectManagedNodeVersion(range, { setting: 'latest' }), '26.15.1')
  // Invalid ranges keep the legacy lower-bound behavior.
  assert.equal(selectManagedNodeVersion('not-a-range', { installed: ['24.22.3'] }), MANAGED_NODE_VERSION_FALLBACK)
  // Bounded ranges choose the newest known release that actually satisfies them.
  assert.equal(selectManagedNodeVersion('<26.13.1'), '24.22.3')
  assert.equal(selectManagedNodeVersion('<=26.13.1'), '26.13.1')
})

test('buildNodeScanScript lists managed builds without any network access', () => {
  const script = buildNodeScanScript(LAYOUT)
  assert.ok(script.includes(`NODE_DIR='${NODE_DIR}'`), script)
  assert.match(script, /bin\/npx/)
  assert.doesNotMatch(script, /curl|wget|SHASUMS/)
})

test('parseNodeScanOutput keeps versions, drops duplicates and junk', () => {
  const output = [
    `NODE\t24.9.0\t${NODE_DIR}/v24.9.0`,
    `NODE\tv24.9.0\t${NODE_DIR}/v24.9.0`,
    `NODE\tnot-a-version\t${NODE_DIR}/junk`,
    `NODE\t24.22.3\t${NODE_DIR}/v24.22.3`,
    'garbage',
  ].join('\n')
  assert.deepEqual(
    parseNodeScanOutput(output).map((entry) => entry.version),
    ['24.9.0', '24.22.3'],
  )
})

test('buildNodeChecksumScript pins the version and asks for the exact asset', () => {
  const script = buildNodeChecksumScript({ downloadDir: LAYOUT.downloadDir, version: VERSION, arch: 'x64' })
  assert.ok(script.includes(`VERSION='${VERSION}'`), script)
  assert.match(script, /SHASUMS256\.txt/)
  assert.ok(script.includes(`FILE="node-v$VERSION-linux-x64.tar.gz"`), script)
  for (const base of NODE_DIST_BASES) assert.ok(script.includes(base), base)
})

test('parseNodeChecksumOutput accepts only a known host and a hex checksum', () => {
  const line = `CHECKSUM\thttps://nodejs.org/dist\t${SHA}`
  assert.deepEqual(parseChecksum(line), { base: 'https://nodejs.org/dist', version: VERSION, sha256: SHA, file: FILE })
  assert.equal(parseChecksum(`CHECKSUM\thttps://evil.example\t${SHA}`), null)
  assert.equal(parseChecksum(`CHECKSUM\thttps://nodejs.org/dist\tzzz`), null)
  assert.equal(parseChecksum(''), null)
})

test('buildNodeInstallScript verifies the checksum before unpacking', () => {
  const script = buildNodeInstallScript({
    layout: LAYOUT,
    release: { base: 'https://nodejs.org/dist', version: VERSION, sha256: SHA, file: FILE },
  })
  assert.ok(script.includes(`VERSION='${VERSION}'`), script)
  assert.ok(script.includes(`SHA='${SHA}'`), script)
  assert.ok(script.includes(`FILE='${FILE}'`), script)
  assert.ok(script.includes(`NODE_DIR='${NODE_DIR}'`), script)
  assert.match(script, /sha256sum -c -/)
  assert.match(script, /tar -xzf/)
  assert.ok(script.indexOf('GOT=') < script.indexOf('mv "$TMPX" "$BINDIR"'))
  for (const base of NODE_DIST_BASES) assert.ok(script.includes(base), base)
})
/** An ssh double answering the scan, the checksum and the install script from `input`. */
function fakeNodeSsh(input = {}) {
  const calls = []
  return {
    calls,
    async exec(command, options = {}) {
      calls.push({ command, options })
      if (command.includes('SHASUMS256.txt')) {
        const checksum = input.checksum ?? { code: 5 }
        return { code: checksum.code, stdout: checksum.stdout ?? '', stderr: checksum.stderr ?? '' }
      }
      if (command.startsWith('set -eu\nNODE_DIR=') && command.includes('tar -xzf')) {
        if (input.install) return input.install(options, command)
        const nodeDir = /NODE_DIR='([^']+)'/.exec(command)?.[1] ?? NODE_DIR
        const version = /VERSION='([^']+)'/.exec(command)?.[1] ?? VERSION
        options.onStdout?.(`STEP\textract\nREADY\t${nodeDir}/v${version}\n`)
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: input.scan ?? '', stderr: '' }
    },
  }
}

test('ensureRemoteNode reuses the pinned build without touching the network', async () => {
  const ssh = fakeNodeSsh({ scan: `NODE\t${VERSION}\t${NODE_DIR}/v${VERSION}\n` })
  const result = await ensure(ssh)
  assert.equal(result.version, VERSION)
  assert.equal(result.npxPath, `${NODE_DIR}/v${VERSION}/bin/npx`)
  assert.equal(result.nodeBinDir, `${NODE_DIR}/v${VERSION}/bin`)
  assert.equal(result.installed, false)
  assert.equal(ssh.calls.length, 1, 'only the scan may run when the pinned build is present')
})

test('ensureRemoteNode installs the pinned build when only another version is present', async () => {
  const ssh = fakeNodeSsh({
    scan: `NODE\t24.22.3\t${NODE_DIR}/v24.22.3\n`,
    checksum: { code: 0, stdout: `CHECKSUM\thttps://nodejs.org/dist\t${SHA}\n` },
  })
  const events = []
  const result = await ensureRemoteNode(ssh, {
    facts: makeFacts(),
    layout: LAYOUT,
    onProgress: (event) => events.push(event),
  })
  assert.equal(result.version, VERSION)
  assert.equal(result.installed, true)
  assert.equal(ssh.calls.length, 3, 'scan, checksum and install each run once')
  const steps = events.map((event) => event.step)
  assert.ok(steps.includes('checksum'))
  assert.ok(steps.includes('install'))
  assert.ok(steps.includes('ready'))
})

test('ensureRemoteNode reuses the highest installed managed build allowed by engines.node', async () => {
  const range = '^24.22.3 || >=26.13.1'
  const ssh = fakeNodeSsh({
    scan: `NODE\t24.22.3\t${NODE_DIR}/v24.22.3\nNODE\t26.15.1\t${NODE_DIR}/v26.15.1\n`,
  })
  const result = await ensureRemoteNode(ssh, {
    facts: makeFacts(),
    layout: LAYOUT,
    engineRange: range,
    nodeVersionSetting: 'auto',
  })
  assert.equal(result.version, '26.15.1')
  assert.equal(result.installed, false)
  assert.equal(result.npxPath, `${NODE_DIR}/v26.15.1/bin/npx`)
  assert.equal(ssh.calls.length, 1, 'both builds are already present; only the scan runs')
})

test('ensureRemoteNode installs 26.15.1 when only the compatible 24.x build is present', async () => {
  const ssh = fakeNodeSsh({
    scan: `NODE\t24.22.3\t${NODE_DIR}/v24.22.3\n`,
    checksum: { code: 0, stdout: `CHECKSUM\thttps://nodejs.org/dist\t${SHA}\n` },
  })
  const events = []
  const result = await ensureRemoteNode(ssh, {
    facts: makeFacts(),
    layout: LAYOUT,
    engineRange: '^24.22.3 || >=26.13.1',
    nodeVersionSetting: 'auto',
    onProgress: (event) => events.push(event),
  })
  assert.equal(result.version, '26.15.1')
  assert.equal(result.installed, true)
  assert.equal(ssh.calls.length, 3, 'scan, checksum and install each run once')
  assert.ok(ssh.calls[1].command.includes("VERSION='26.15.1'"), ssh.calls[1].command)
  assert.ok(events.some((event) => event.step === 'install' && event.version === '26.15.1'))
})

test('ensureRemoteNode falls back to an installed compatible build when 26.15.1 cannot be installed', async () => {
  const ssh = fakeNodeSsh({
    scan: `NODE\t24.22.3\t${NODE_DIR}/v24.22.3\n`,
    checksum: { code: 0, stdout: `CHECKSUM\thttps://nodejs.org/dist\t${SHA}\n` },
    install: (options) => {
      options.onStdout?.('FAILED\tdownload\n')
      return { code: 6, stdout: '', stderr: '' }
    },
  })
  const events = []
  const result = await ensureRemoteNode(ssh, {
    facts: makeFacts(),
    layout: LAYOUT,
    engineRange: '^24.22.3 || >=26.13.1',
    nodeVersionSetting: 'auto',
    onProgress: (event) => events.push(event),
  })
  assert.equal(result.version, '24.22.3')
  assert.equal(result.installed, false)
  assert.equal(result.npxPath, `${NODE_DIR}/v24.22.3/bin/npx`)
  assert.equal(ssh.calls.length, 3)
  assert.ok(events.some((event) => event.step === 'fallback' && event.version === '24.22.3'))
})

test('ensureRemoteNode falls back after a resolution failure and never falls back for an explicit setting', async () => {
  const range = '^24.22.3 || >=26.13.1'
  const noRelease = fakeNodeSsh({
    scan: `NODE\t24.22.3\t${NODE_DIR}/v24.22.3\n`,
    checksum: { code: 5 },
  })
  const fallback = await ensureRemoteNode(noRelease, {
    facts: makeFacts(),
    layout: LAYOUT,
    engineRange: range,
    nodeVersionSetting: 'auto',
  })
  assert.equal(fallback.version, '24.22.3')
  assert.equal(noRelease.calls.length, 2, 'scan, then the failed checksum resolution')

  const pinned = fakeNodeSsh({
    scan: `NODE\t26.15.1\t${NODE_DIR}/v26.15.1\n`,
    checksum: { code: 5 },
  })
  await assert.rejects(
    () =>
      ensureRemoteNode(pinned, {
        facts: makeFacts(),
        layout: LAYOUT,
        engineRange: range,
        nodeVersionSetting: '24.22.3',
      }),
    (error) => error.code === 'remote-node-install-failed',
  )
})

test('ensureRemoteNode does not fall back to an installed build the engine range rejects', async () => {
  const ssh = fakeNodeSsh({
    scan: `NODE\t24.22.3\t${NODE_DIR}/v24.22.3\n`,
    checksum: { code: 5 },
  })
  await assert.rejects(
    () =>
      ensureRemoteNode(ssh, {
        facts: makeFacts(),
        layout: LAYOUT,
        engineRange: '>=26.13.1 <26.15.0',
        nodeVersionSetting: 'auto',
      }),
    (error) => error.code === 'remote-node-install-failed',
  )
  assert.equal(ssh.calls.length, 2)
})

test('ensureRemoteNode reports a typed failure and keeps its reason attached', async () => {
  const noChecksum = fakeNodeSsh({ checksum: { code: 5, stderr: 'curl: (6) Could not resolve host' } })
  await assert.rejects(
    () => ensure(noChecksum),
    (error) =>
      error.code === 'remote-node-install-failed' &&
      error.detail.zh.includes('无法从') &&
      /Could not resolve host/.test(error.technical ?? ''),
  )
  const failedInstall = fakeNodeSsh({
    checksum: { code: 0, stdout: `CHECKSUM\thttps://nodejs.org/dist\t${SHA}\n` },
    install: (options) => {
      options.onStdout?.('FAILED\tchecksum\n')
      return { code: 6, stdout: '', stderr: '' }
    },
  })
  await assert.rejects(
    () => ensure(failedInstall),
    (error) => error.code === 'remote-node-install-failed' && /checksum/.test(error.detail.en),
  )
})

test('ensureRemoteNode refuses an unusable remote before any download', async () => {
  const cases = [
    { facts: { os: 'Darwin' }, code: 'unsupported-os' },
    { facts: { libc: 'musl' }, code: 'remote-node-install-failed' },
    { facts: { glibcVersion: '2.17' }, code: 'remote-node-install-failed' },
    { facts: { arch: 'i686' }, code: 'remote-node-install-failed' },
    { facts: { home: '' }, code: 'remote-node-install-failed' },
    { facts: { diskFreeKb: 1000 }, code: 'remote-node-install-failed' },
  ]
  for (const item of cases) {
    const ssh = fakeNodeSsh()
    const facts = item.facts.home === '' ? makeFacts({ home: '' }) : makeFacts(item.facts)
    await assert.rejects(
      () => ensureRemoteNode(ssh, { facts, layout: LAYOUT }),
      (error) => error.code === item.code,
      JSON.stringify(item.facts),
    )
    assert.equal(ssh.calls.length, 0, `no exec for ${JSON.stringify(item.facts)}`)
  }
})

test('applyManagedNodeFacts swaps in the managed binaries and keeps the other facts', () => {
  const facts = makeFacts({ curlPath: null, wgetPath: '/usr/bin/wget' })
  const patched = applyManagedNodeFacts(facts, {
    version: 'v24.9.0',
    nodePath: `${BIN}/node`,
    npmPath: `${BIN}/npm`,
    npxPath: `${BIN}/npx`,
  })
  assert.equal(patched.nodeVersion, '24.9.0')
  assert.equal(patched.nodePath, `${BIN}/node`)
  assert.equal(patched.npxPath, `${BIN}/npx`)
  assert.equal(patched.curlPath, null)
  assert.equal(patched.wgetPath, '/usr/bin/wget')
  assert.equal(patched.arch, 'x86_64')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { FakeTunnel, FakeSsh, createHost, fakeSecretStore, makeTestService, waitFor } from '../helpers/fake-remote.ts'
import { parseAttachCommandOutput, runRemoteCommand, safeCommandDetail } from '../../dist/src/connect/attach-command.js'
import {
  ATTACH_COMMAND_MAX_BYTES,
  ATTACH_COMMAND_MAX_LENGTH,
  ATTACH_COMMAND_TIMEOUT_MS,
  REMOTE_MANAGE_TIMEOUT_MS,
} from '../../dist/src/constants.js'

const ATTACH = 'dsh_web url --json'
const RESTART = 'dsh_web restart'
const STOP = 'dsh_web stop'
const OLD_TOKEN = 'tok_old_attach_secret'
const NEW_TOKEN = 'tok_new_attach_secret'
const URL_TOKEN = 'tok_url_attach_secret'
const jsonLine = (url, pid) => JSON.stringify({ ok: true, url, source: 'config', pid, port: 3080 })
const messagesOf = (service, id) => (service.runtimes.get(id)?.logs ?? []).map((entry) => entry.message).join('\n')

test('parseAttachCommandOutput: JSON line wins and carries url/token/pid', () => {
  const url = `http://127.0.0.1:3080/?token=${NEW_TOKEN}`
  const parsed = parseAttachCommandOutput(`banner line\n${jsonLine(url, 5321)}\n`)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.source, 'json')
  assert.deepEqual(parsed.target, { port: 3080, token: NEW_TOKEN, urlHost: '127.0.0.1', pid: 5321 })
})

test('parseAttachCommandOutput: JSON ok:false fails and stays redacted even with a URL on the line', () => {
  const raw = JSON.stringify({
    ok: false,
    error: `instance conflict token=${NEW_TOKEN} url=http://127.0.0.1:3080/?token=${NEW_TOKEN}`,
  })
  const parsed = parseAttachCommandOutput(raw)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.reason, 'json-failure')
  assert.ok(parsed.detail.includes('instance conflict'))
  assert.ok(parsed.detail.includes('<redacted>'))
  assert.ok(!parsed.detail.includes(NEW_TOKEN), 'the JSON failure diagnostic must not echo the token')
})

test('parseAttachCommandOutput: JSON record without a usable url fails instead of falling back to plain text', () => {
  const url = `http://127.0.0.1:3080/?token=${NEW_TOKEN}`
  assert.equal(parseAttachCommandOutput(`${url}\n{"ok":true,"pid":1}\n`).reason, 'json-url-missing')
  assert.equal(parseAttachCommandOutput('{"ok":true,"url":"ftp://127.0.0.1:3080/?token=x"}').reason, 'url-invalid')
  assert.equal(
    parseAttachCommandOutput('{"ok":true,"url":"http://example.com:3080/?token=x"}').reason,
    'url-non-loopback',
  )
  assert.equal(parseAttachCommandOutput('{"ok":true,"url":"http://127.0.0.1:0/?token=x"}').reason, 'url-port')
  assert.equal(parseAttachCommandOutput('{"ok":true,"url":"http://127.0.0.1:3080/"}').reason, 'token-missing')
})

test('parseAttachCommandOutput: plain stdout picks the last valid loopback URL with a token', () => {
  const first = parseAttachCommandOutput(
    `starting http://127.0.0.1:1111/?token=old_token\ndsh web: http://127.0.0.1:3080/?token=${NEW_TOKEN}`,
  )
  assert.equal(first.ok, true)
  assert.equal(first.source, 'url')
  assert.deepEqual(first.target, { port: 3080, token: NEW_TOKEN, urlHost: '127.0.0.1', pid: null })
  // A later non-loopback candidate is rejected and the earlier loopback URL still wins.
  const second = parseAttachCommandOutput(
    `http://127.0.0.1:3080/?token=${NEW_TOKEN}\nsee https://example.com/x?token=foreign`,
  )
  assert.equal(second.ok, true)
  assert.equal(second.target.token, NEW_TOKEN)
})

test('parseAttachCommandOutput: missing, malformed, non-loopback and token-less output fails clearly', () => {
  assert.equal(parseAttachCommandOutput('nothing useful here').reason, 'url-missing')
  assert.equal(parseAttachCommandOutput('').reason, 'url-missing')
  assert.equal(parseAttachCommandOutput('http://10.0.0.5:3080/?token=x').reason, 'url-non-loopback')
  assert.equal(parseAttachCommandOutput('http://127.0.0.1:3080/').reason, 'token-missing')
})

test('runRemoteCommand: single non-interactive exec with bounded timeout/bytes and redacted diagnostics', async () => {
  let seen = null
  let attempts = 0
  const ssh = new FakeSsh({
    exec: async (command, options) => {
      attempts += 1
      seen = { command, options }
      return { code: 1, signal: null, stdout: `failed token=${NEW_TOKEN}`, stderr: '', timedOut: false }
    },
  })
  await ssh.connect()
  const result = await runRemoteCommand(ssh, ATTACH, { timeoutMs: 1234 })
  assert.equal(seen.command, ATTACH)
  assert.equal(seen.options.timeoutMs, 1234)
  assert.equal(seen.options.maxBytes, ATTACH_COMMAND_MAX_BYTES)
  assert.equal(result.ok, false)
  assert.equal(result.code, 1)
  assert.equal(attempts, 1, 'a generic failure is not retried through a login shell')
  assert.ok(result.detail.includes('<redacted>'))
  assert.ok(!result.detail.includes(NEW_TOKEN), 'failed command diagnostics are redacted')
  assert.ok(!safeCommandDetail(`url=http://127.0.0.1:3080/?token=${NEW_TOKEN}`).includes(NEW_TOKEN))
})

test('runRemoteCommand: a timed-out exec is reported as a failure, not as empty success', async () => {
  const ssh = new FakeSsh({
    exec: async () => ({ code: null, signal: null, stdout: '', stderr: '', timedOut: true }),
  })
  await ssh.connect()
  const result = await runRemoteCommand(ssh, ATTACH)
  assert.equal(result.ok, false)
  assert.equal(result.timedOut, true)
  assert.ok(ATTACH_COMMAND_TIMEOUT_MS > 0)
  assert.ok(ATTACH_COMMAND_MAX_LENGTH >= 256)
})

test('runRemoteCommand: missing executable or container wrapper failure retries once through bash -lc', async () => {
  const calls = []
  const ssh = new FakeSsh({
    exec: async (command, options) => {
      calls.push({ command, options })
      if (calls.length === 1) {
        return {
          code: 3,
          signal: null,
          stdout: '',
          stderr: 'ERROR: 当前在容器内（qcc-ai.sif），dsh_web 不可用。',
          timedOut: false,
        }
      }
      return {
        code: 0,
        signal: null,
        stdout: `${jsonLine(`http://127.0.0.1:3080/?token=${NEW_TOKEN}`, 4321)}\n`,
        stderr: '',
        timedOut: false,
      }
    },
  })
  await ssh.connect()
  const result = await runRemoteCommand(ssh, `'/mnt/scripts/helper' url --json`, { timeoutMs: 1234 })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].command, `'/mnt/scripts/helper' url --json`)
  assert.ok(calls[1].command.startsWith('bash -lc '), 'fallback goes through a login shell')
  assert.ok(calls[1].command.includes('/mnt/scripts/helper') && calls[1].command.includes('url --json'))
  assert.equal(calls[1].options.timeoutMs, 1234)
  assert.equal(result.ok, true)
  assert.equal(result.loginShell, true)
  assert.equal(result.code, 0)
})

test('runRemoteCommand: a bare dsh_web failure is never wrapped in a login shell and keeps redacted direct diagnostics', async () => {
  const calls = []
  const ssh = new FakeSsh({
    exec: async (command) => {
      calls.push(command)
      if (calls.length === 1) {
        return {
          code: 127,
          signal: null,
          stdout: `token=${OLD_TOKEN}`,
          stderr: `command not found token=${OLD_TOKEN}`,
          timedOut: false,
        }
      }
      return {
        code: 127,
        signal: null,
        stdout: '',
        stderr: `bash: dsh_web: command not found token=${NEW_TOKEN}`,
        timedOut: false,
      }
    },
  })
  await ssh.connect()
  const result = await runRemoteCommand(ssh, 'dsh_web url --json')
  assert.equal(calls.length, 1)
  assert.equal(calls[0], 'dsh_web url --json')
  assert.equal(result.ok, false)
  assert.equal(result.code, 127)
  assert.equal(result.loginShell, undefined)
  assert.ok(result.detail.includes('command not found'))
  assert.ok(!result.detail.includes('login-shell ['))
  assert.ok(!result.detail.includes(OLD_TOKEN))
  assert.ok(!result.detail.includes(NEW_TOKEN))
})

/** A service whose SSH exec answers the attach/restart/stop commands from a mutable script state. */
async function commandService(options = {}) {
  const calls = []
  const sshs = []
  const tunnels = []
  const secrets = fakeSecretStore()
  const state = { attach: 'old', restart: 'ok', stop: 'ok', ...(options.state ?? {}) }
  let startWebCalls = 0
  let stopWebCalls = 0
  const exec = async (command, execOptions) => {
    calls.push({ command, options: execOptions })
    if (command === ATTACH) {
      if (state.attach === 'old') {
        return {
          code: 0,
          signal: null,
          stdout: `${jsonLine(`http://127.0.0.1:3080/?token=${OLD_TOKEN}`, 4321)}\n`,
          stderr: '',
          timedOut: false,
        }
      }
      if (state.attach === 'fail') {
        return { code: 1, signal: null, stdout: '', stderr: `no instance token=${OLD_TOKEN}`, timedOut: false }
      }
      return {
        code: 0,
        signal: null,
        stdout: `${jsonLine(`http://127.0.0.1:3080/?token=${NEW_TOKEN}`, 5321)}\n`,
        stderr: '',
        timedOut: false,
      }
    }
    if (command === RESTART) {
      if (state.restart === 'fail') {
        return {
          code: 7,
          signal: null,
          stdout: '',
          stderr: `restart blew up token=${OLD_TOKEN} url=http://127.0.0.1:3080/?token=${OLD_TOKEN}`,
          timedOut: false,
        }
      }
      return { code: 0, signal: null, stdout: 'restarted\n', stderr: '', timedOut: false }
    }
    if (command === STOP) {
      if (state.stop === 'fail') {
        return { code: 9, signal: null, stdout: '', stderr: `stop blew up token=${NEW_TOKEN}`, timedOut: false }
      }
      return { code: 0, signal: null, stdout: 'stopped\n', stderr: '', timedOut: false }
    }
    return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false }
  }
  const made = await makeTestService({
    secrets,
    sshFactory: (sshOptions) => {
      const ssh = new FakeSsh({ options: sshOptions, exec })
      sshs.push(ssh)
      return ssh
    },
    tunnelFactory: async (tunnelOptions) => {
      const tunnel = new FakeTunnel(46000 + tunnels.length + 1)
      tunnels.push({ remotePort: tunnelOptions.remotePort, tunnel })
      return tunnel
    },
    startWeb: async () => {
      startWebCalls += 1
      throw new Error('command/attach mode must never launch a remote instance')
    },
    stopWeb: async () => {
      stopWebCalls += 1
      return { ok: true, output: 'STOPPED' }
    },
    resolveRemote: async () => ({ ok: false, reason: 'no-running-web' }),
  })
  return {
    made,
    service: made.service,
    state,
    calls,
    sshs,
    tunnels,
    secrets,
    startCalls: () => startWebCalls,
    stopCalls: () => stopWebCalls,
  }
}

const commandAttach = {
  mode: 'command',
  command: ATTACH,
  restartCommand: RESTART,
  stopCommand: STOP,
}

test('command attach: connect runs the command only, keeps the token in the credential store and never logs it', async () => {
  const t = await commandService()
  const host = await createHost(t.service, { attach: commandAttach })
  await t.service.connect(host.id)
  await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'command attach connected' })
  const runtime = t.service.runtimes.get(host.id)
  const view = t.service.snapshot().hosts[0]
  assert.equal(view.status, 'connected')
  assert.equal(view.attachMode, 'command')
  assert.equal(view.attachCommand, ATTACH)
  assert.equal(view.restartCommand, RESTART)
  assert.equal(view.stopCommand, STOP)
  assert.equal(view.attachUrl, null)
  assert.equal(view.attachLogPath, null)
  assert.equal(view.attachTokenSaved, true)
  // One SSH exec, with the configured command, no TTY and bounded time/output.
  assert.equal(t.calls.length, 1)
  assert.equal(t.calls[0].command, ATTACH)
  assert.equal(t.calls[0].options.timeoutMs, ATTACH_COMMAND_TIMEOUT_MS)
  assert.equal(t.calls[0].options.maxBytes, ATTACH_COMMAND_MAX_BYTES)
  assert.equal(runtime.token, OLD_TOKEN)
  assert.equal(runtime.attachToken, OLD_TOKEN)
  assert.equal(t.secrets.store.get('attach-token-' + host.id), OLD_TOKEN)
  assert.equal(runtime.remote.port, 3080)
  assert.equal(runtime.remote.pid, 4321)
  assert.equal(t.tunnels.length, 1)
  assert.equal(t.tunnels[0].remotePort, 3080)
  assert.equal(t.tunnels[0].tunnel.localPort, 46001)
  assert.equal(runtime.tunnel.localPort, 46001)
  // The command is the instance's owner: connecting never launches or stops a remote process.
  assert.equal(t.startCalls(), 0)
  assert.equal(t.stopCalls(), 0)
  // Token never appears in views, logs or serialized runtime state.
  assert.ok(!JSON.stringify(t.service.snapshot()).includes(OLD_TOKEN))
  assert.ok(!messagesOf(t.service, host.id).includes(OLD_TOKEN))
  assert.ok(!JSON.stringify(runtime.error ?? {}).includes(OLD_TOKEN))
  await t.service.shutdown()
})

test('command attach: reconnect re-runs the command for a fresh URL/token and refreshes the credential store', async () => {
  const t = await commandService()
  const host = await createHost(t.service, { attach: commandAttach })
  await t.service.connect(host.id)
  await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'initial command attach' })
  t.state.attach = 'new'
  await t.service.reconnect(host.id)
  const runtime = t.service.runtimes.get(host.id)
  await waitFor(
    () =>
      runtime.status === 'connected' &&
      runtime.token === NEW_TOKEN &&
      t.calls.filter((call) => call.command === ATTACH).length === 2,
    { label: 'command re-run on reconnect' },
  )
  assert.equal(t.secrets.store.get('attach-token-' + host.id), NEW_TOKEN)
  assert.equal(runtime.attachToken, NEW_TOKEN)
  assert.equal(runtime.remote.pid, 5321)
  assert.equal(runtime.remote.port, 3080)
  assert.equal(t.tunnels.length >= 2, true)
  assert.equal(t.tunnels.at(-1).remotePort, 3080)
  assert.equal(t.tunnels.at(-1).tunnel.localPort, runtime.tunnel.localPort)
  assert.equal(t.startCalls(), 0, 'reconnect must not launch a managed instance')
  assert.equal(t.stopCalls(), 0, 'reconnect must not stop the remote instance')
  assert.ok(!JSON.stringify(t.service.snapshot()).includes(NEW_TOKEN))
  assert.ok(!messagesOf(t.service, host.id).includes(NEW_TOKEN))
  assert.ok(!messagesOf(t.service, host.id).includes(OLD_TOKEN))
  await t.service.shutdown()
})

test('command attach: restart runs restartCommand, re-resolves the attach URL and rebuilds the tunnel on the same port; stop runs stopCommand and releases the link', async () => {
  const t = await commandService()
  const host = await createHost(t.service, { attach: commandAttach })
  await t.service.connect(host.id)
  await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'initial command attach' })
  const runtime = t.service.runtimes.get(host.id)
  const firstTunnel = t.tunnels[0].tunnel
  t.state.attach = 'new'

  await t.service.restart(host.id)
  await waitFor(
    () =>
      runtime.restarts.length === 1 &&
      runtime.restarts[0].kind === 'command-restart' &&
      runtime.status === 'connected' &&
      runtime.remote.localPort === 46002,
    { label: 'command restart finished' },
  )
  const restartCall = t.calls.find((call) => call.command === RESTART)
  assert.ok(restartCall, 'restartCommand was executed over SSH exec')
  assert.equal(restartCall.options.timeoutMs, REMOTE_MANAGE_TIMEOUT_MS)
  assert.equal(restartCall.options.maxBytes, ATTACH_COMMAND_MAX_BYTES)
  assert.equal(t.calls.filter((call) => call.command === ATTACH).length, 2, 'attach command re-run after restart')
  assert.deepEqual(
    {
      kind: runtime.restarts[0].kind,
      fromPort: runtime.restarts[0].fromPort,
      toPort: runtime.restarts[0].toPort,
      pid: runtime.restarts[0].pid,
      source: runtime.restarts[0].source,
    },
    { kind: 'command-restart', fromPort: 3080, toPort: 3080, pid: 5321, source: 'command' },
  )
  assert.equal(firstTunnel.closed, true, 'old local tunnel closed')
  assert.equal(t.tunnels.length, 2)
  assert.equal(t.tunnels[1].remotePort, 3080)
  assert.equal(t.tunnels[1].tunnel.closed, false)
  assert.equal(runtime.tunnel.localPort, 46002)
  assert.equal(runtime.token, NEW_TOKEN)
  assert.equal(t.secrets.store.get('attach-token-' + host.id), NEW_TOKEN)
  assert.equal(t.startCalls(), 0, 'restart goes through the command, never a second launched instance')
  assert.equal(t.stopCalls(), 0)
  assert.ok(!messagesOf(t.service, host.id).includes(NEW_TOKEN))
  assert.ok(!messagesOf(t.service, host.id).includes(OLD_TOKEN))

  const stopped = await t.service.stopRemote(host.id)
  assert.deepEqual(stopped, { ok: true, pid: 5321 })
  const view = t.service.snapshot().hosts[0]
  assert.equal(view.status, 'disconnected')
  assert.equal(view.attachTokenSaved, false)
  assert.equal(t.calls.filter((call) => call.command === STOP).length, 1)
  assert.equal(t.secrets.store.has('attach-token-' + host.id), false)
  assert.equal(runtime.attachToken, null)
  assert.equal(runtime.token, null)
  assert.equal(runtime.tunnel, null)
  assert.equal(runtime.ssh, null)
  assert.equal(t.tunnels[1].tunnel.closed, true, 'stopping closes the local tunnel')
  assert.equal(t.startCalls(), 0)
  assert.equal(t.stopCalls(), 0, 'a configured stop command replaces the managed ownership stop')
  const log = messagesOf(t.service, host.id)
  assert.match(log, /stop remote: remote stop command succeeded/)
  assert.match(log, /stop remote: the remote DSH is stopped; the host is kept and can be reconnected/)
  assert.ok(!log.includes(NEW_TOKEN))
  assert.ok(!JSON.stringify(t.service.snapshot()).includes(NEW_TOKEN))
  await t.service.shutdown()
})

test('command attach: a failed restart command reports the redacted error without launching/stopping anything', async () => {
  const t = await commandService()
  const host = await createHost(t.service, { attach: commandAttach })
  await t.service.connect(host.id)
  await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'initial command attach' })
  const runtime = t.service.runtimes.get(host.id)
  const tunnelBefore = runtime.tunnel
  t.state.restart = 'fail'
  await t.service.restart(host.id)
  await waitFor(() => runtime.restartPromise === null && runtime.error?.code === 'restart-unavailable', {
    label: 'restart failure published',
  })
  assert.equal(runtime.error.detail.en.includes('exit code 7'), true)
  assert.equal(runtime.error.detail.en.includes('restart blew up'), true)
  const errorJson = JSON.stringify(runtime.error)
  assert.ok(errorJson.includes('<redacted>'), 'technical detail keeps diagnostics but masks the token')
  assert.ok(!errorJson.includes(OLD_TOKEN), 'restart failure never echoes the token')
  assert.ok(!messagesOf(t.service, host.id).includes(OLD_TOKEN))
  assert.equal(t.calls.filter((call) => call.command === ATTACH).length, 1, 'failed restart does not resolve a target')
  assert.equal(t.calls.filter((call) => call.command === RESTART).length, 1)
  // The restart.failed transition publishes the error and tears down the stale local link for a later reconnect;
  // the remote instance itself is never touched because only the configured command manages it.
  assert.equal(runtime.status, 'error')
  assert.equal(runtime.tunnel, null)
  assert.equal(tunnelBefore.closed, true)
  assert.equal(t.tunnels.length, 1)
  assert.equal(t.startCalls(), 0)
  assert.equal(t.stopCalls(), 0, 'failed restart never falls back to stopping/starting a process')
  await t.service.shutdown()
})

test('command attach: a failed stop command keeps the connection and token, and never proves ownership/kills a pid', async () => {
  const t = await commandService()
  const host = await createHost(t.service, { attach: commandAttach })
  await t.service.connect(host.id)
  await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'initial command attach' })
  const runtime = t.service.runtimes.get(host.id)
  const tunnelBefore = runtime.tunnel
  t.state.stop = 'fail'
  await assert.rejects(t.service.stopRemote(host.id), (error) => {
    assert.equal(error.code, 'stop-unavailable')
    assert.ok(error.detail.en.includes('exit code 9'))
    assert.ok(error.detail.en.includes('stop blew up'))
    const json = JSON.stringify(error)
    assert.ok(json.includes('<redacted>'))
    assert.ok(!json.includes(NEW_TOKEN) && !json.includes(OLD_TOKEN), 'stop failure never echoes a token')
    return true
  })
  assert.equal(t.service.snapshot().hosts[0].status, 'connected')
  assert.equal(runtime.tunnel, tunnelBefore)
  assert.equal(tunnelBefore.closed, false)
  assert.equal(runtime.ssh.connected, true)
  assert.equal(runtime.attachToken, OLD_TOKEN)
  assert.equal(t.secrets.store.get('attach-token-' + host.id), OLD_TOKEN)
  assert.equal(t.calls.filter((call) => call.command === STOP).length, 1)
  assert.equal(t.startCalls(), 0)
  assert.equal(t.stopCalls(), 0)
  assert.ok(!messagesOf(t.service, host.id).includes(NEW_TOKEN))
  assert.ok(!messagesOf(t.service, host.id).includes(OLD_TOKEN))
  await t.service.shutdown()
})

test('command attach: a failing attach command reports attach-failed without leaking the token and never starts/stops anything', async () => {
  const t = await commandService({ state: { attach: 'fail' } })
  const host = await createHost(t.service, { attach: commandAttach })
  await t.service.connect(host.id)
  const runtime = t.service.runtimes.get(host.id)
  await waitFor(() => runtime.error?.code === 'attach-failed' && runtime.connectPromise === null, {
    label: 'attach command failure published',
  })
  assert.equal(runtime.status, 'error')
  assert.equal(runtime.error.detail.en.includes('exit code 1'), true)
  assert.ok(JSON.stringify(runtime.error).includes('<redacted>'))
  assert.ok(!JSON.stringify(runtime.error).includes(OLD_TOKEN))
  assert.ok(!messagesOf(t.service, host.id).includes(OLD_TOKEN))
  assert.equal(t.secrets.store.has('attach-token-' + host.id), false)
  assert.equal(t.startCalls(), 0)
  assert.equal(t.stopCalls(), 0)
  assert.equal(t.tunnels.length, 0)
  await t.service.shutdown()
})

test('command mode without management commands refuses restart/stop with clear errors and runs no remote management command', async () => {
  const t = await commandService()
  const host = await createHost(t.service, { attach: { mode: 'command', command: ATTACH } })
  await t.service.connect(host.id)
  await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'command attach connected' })
  await assert.rejects(
    t.service.restart(host.id),
    (error) => error.code === 'restart-unavailable' && error.detail.en.includes('restartCommand'),
  )
  await assert.rejects(
    t.service.stopRemote(host.id),
    (error) => error.code === 'stop-unavailable' && error.detail.en.includes('stopCommand'),
  )
  assert.equal(t.calls.filter((call) => call.command === ATTACH).length, 1)
  assert.equal(t.startCalls(), 0)
  assert.equal(t.stopCalls(), 0)
  assert.equal(t.service.snapshot().hosts[0].status, 'connected')
  await t.service.shutdown()
})

test('configured URL attach host: restart/stop commands are allowed without ever launching a managed instance', async () => {
  const t = await commandService()
  const host = await createHost(t.service, {
    attach: {
      mode: 'url',
      url: `http://127.0.0.1:3080/?token=${URL_TOKEN}`,
      restartCommand: RESTART,
      stopCommand: STOP,
    },
  })
  await t.service.connect(host.id)
  await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'url attach connected' })
  const runtime = t.service.runtimes.get(host.id)
  assert.equal(t.startCalls(), 0)
  assert.equal(t.secrets.store.get('attach-token-' + host.id), URL_TOKEN)
  await t.service.restart(host.id)
  await waitFor(() => runtime.restarts.length === 1 && runtime.status === 'connected', {
    label: 'url attach command restart',
  })
  assert.equal(runtime.restarts[0].kind, 'command-restart')
  assert.equal(runtime.restarts[0].source, 'url')
  assert.equal(t.calls.filter((call) => call.command === RESTART).length, 1)
  assert.equal(t.startCalls(), 0, 'restart command replaces the disabled managed restart')
  const stopped = await t.service.stopRemote(host.id)
  assert.deepEqual(stopped, { ok: true, pid: null })
  assert.equal(t.calls.filter((call) => call.command === STOP).length, 1)
  assert.equal(t.service.snapshot().hosts[0].status, 'disconnected')
  assert.equal(t.secrets.store.has('attach-token-' + host.id), false)
  assert.equal(t.stopCalls(), 0)
  assert.ok(!messagesOf(t.service, host.id).includes(URL_TOKEN))
  await t.service.shutdown()
})

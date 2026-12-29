import test from 'node:test'
import assert from 'node:assert/strict'
import {
  deliverSystemNotification,
  normalizeNotification,
  notificationsSupported,
  TOAST_SCRIPT,
} from '../../dist/src/notifications.js'

/** A deterministic child_process.spawn double: records the call and lets the test settle stdin/close/error. */
function fakeSpawn(behavior = {}) {
  const calls = []
  const handlers = { error: [], close: [] }
  const child = {
    killed: false,
    stdin: {
      text: null,
      end(text) {
        this.text = text
        if (behavior.throwOnEnd) throw new Error('closed stdin')
        if (behavior.closeCode !== undefined)
          queueMicrotask(() => handlers.close.forEach((fn) => fn(behavior.closeCode)))
        if (behavior.error) queueMicrotask(() => handlers.error.forEach((fn) => fn(new Error('spawn error'))))
      },
    },
    once(event, fn) {
      handlers[event].push(fn)
      return child
    },
    kill() {
      child.killed = true
    },
  }
  const spawnImpl = (file, args, options) => {
    calls.push({ file, args, options })
    if (behavior.throwOnSpawn) throw new Error('spawn failed')
    return child
  }
  return { calls, child, spawnImpl }
}

test('normalizeNotification bounds user-visible copy, strips controls and rejects empty input', () => {
  assert.equal(normalizeNotification(null), null)
  assert.equal(normalizeNotification({}), null)
  assert.equal(normalizeNotification({ title: ' \n\t ', body: '  ' }), null)
  const cleaned = normalizeNotification({
    title: 'A\u0000\n\t title ' + 'x'.repeat(200),
    body: ' Body\u0007\r\n' + 'y'.repeat(600),
    tag: 'abc def/中文!@#_-.:' + 'z'.repeat(80),
  })
  assert.ok(cleaned)
  assert.equal(cleaned.title.length, 120)
  assert.match(cleaned.title, /^A title x+$/)
  assert.equal(cleaned.body.length, 500)
  assert.match(cleaned.body, /^Body y+$/)
  assert.match(cleaned.tag, /^[A-Za-z0-9_.:-]+$/)
  assert.ok(cleaned.tag.length > 0 && cleaned.tag.length <= 64)
  assert.deepEqual(normalizeNotification({ body: 'Only body' }), {
    title: 'DeepSeek Harness',
    body: 'Only body',
    tag: '',
  })
})

test('notificationsSupported is true only on Windows', () => {
  assert.equal(notificationsSupported('win32'), true)
  assert.equal(notificationsSupported('linux'), false)
  assert.equal(notificationsSupported('darwin'), false)
})

test('deliverSystemNotification degrades to unsupported without spawning on non-Windows hosts', async () => {
  const fake = fakeSpawn()
  const result = await deliverSystemNotification(
    { title: 'Ignored', body: '', tag: '' },
    { platform: 'linux', spawnImpl: fake.spawnImpl },
  )
  assert.deepEqual(result, { delivered: false, reason: 'unsupported' })
  assert.equal(fake.calls.length, 0)
})

test('deliverSystemNotification hands the copy to PowerShell through env and resolves after exit', async () => {
  const fake = fakeSpawn({ closeCode: 0 })
  const result = await deliverSystemNotification(
    { title: 'Build finished', body: 'All tests passed', tag: 'build' },
    { platform: 'win32', spawnImpl: fake.spawnImpl, timeoutMs: 2000 },
  )
  assert.deepEqual(result, { delivered: true })
  assert.equal(fake.calls.length, 1)
  const call = fake.calls[0]
  assert.match(call.file, /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/)
  assert.deepEqual(call.args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'])
  assert.equal(call.options.windowsHide, true)
  assert.deepEqual(call.options.stdio, ['pipe', 'ignore', 'ignore'])
  assert.equal(call.options.env.DRG_TOAST_TITLE, 'Build finished')
  assert.equal(call.options.env.DRG_TOAST_BODY, 'All tests passed')
  assert.equal(fake.child.stdin.text, TOAST_SCRIPT)
  assert.match(TOAST_SCRIPT, /CreateToastNotifier\(\$appId\)/)
  assert.match(TOAST_SCRIPT, /DRG_TOAST_TITLE/)
  assert.match(TOAST_SCRIPT, /dsh:\/\/open/)
})

test('deliverSystemNotification reports non-zero exits and spawn errors as failed', async () => {
  const exitOne = fakeSpawn({ closeCode: 1 })
  assert.deepEqual(
    await deliverSystemNotification(
      { title: 'T', body: '', tag: '' },
      { platform: 'win32', spawnImpl: exitOne.spawnImpl },
    ),
    { delivered: false, reason: 'failed' },
  )
  const spawnThrow = fakeSpawn({ throwOnSpawn: true })
  assert.deepEqual(
    await deliverSystemNotification(
      { title: 'T', body: '', tag: '' },
      { platform: 'win32', spawnImpl: spawnThrow.spawnImpl },
    ),
    { delivered: false, reason: 'failed' },
  )
  const errorEvent = fakeSpawn({ error: true })
  assert.deepEqual(
    await deliverSystemNotification(
      { title: 'T', body: '', tag: '' },
      { platform: 'win32', spawnImpl: errorEvent.spawnImpl },
    ),
    { delivered: false, reason: 'failed' },
  )
  const closedStdin = fakeSpawn({ throwOnEnd: true })
  assert.deepEqual(
    await deliverSystemNotification(
      { title: 'T', body: '', tag: '' },
      { platform: 'win32', spawnImpl: closedStdin.spawnImpl },
    ),
    { delivered: false, reason: 'failed' },
  )
})

test('deliverSystemNotification kills a hung toast host at the timeout', async () => {
  const fake = fakeSpawn()
  const result = await deliverSystemNotification(
    { title: 'Hung', body: '', tag: '' },
    { platform: 'win32', spawnImpl: fake.spawnImpl, timeoutMs: 15 },
  )
  assert.deepEqual(result, { delivered: false, reason: 'failed' })
  assert.equal(fake.child.killed, true)
})

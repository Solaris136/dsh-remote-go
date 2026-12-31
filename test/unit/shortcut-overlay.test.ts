import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fakeDocument, fakeNode } from '../helpers/fake-dom.ts'

const requireFromHere = createRequire(import.meta.url)
const React = requireFromHere('react')
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLIENT_PATH = path.join(REPO_ROOT, 'dist', 'client.js')
const SOURCE = readFileSync(CLIENT_PATH, 'utf8')
const CARRIER_URL = 'http://127.0.0.1:43210/?token=abc'

/** Minimal copy of the client.test.ts loader: one plugin instance per test, with optional window listeners. */
function loadClientPlugin(options: Record<string, any> = {}) {
  const sandbox: Record<string, any> = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: options.requestAnimationFrame,
    cancelAnimationFrame: options.cancelAnimationFrame,
    fetch: options.fetch,
    document: options.document,
    getComputedStyle: options.getComputedStyle,
    URL: options.URL || URL,
    EventSource: options.EventSource,
  }
  sandbox.window = {
    fetch: options.fetch,
    dshDesktop: options.desktop,
    document: options.document,
    open: options.open,
    innerHeight: 800,
    __ModuleLoader__: {
      load(declaration: any) {
        sandbox.__declaration = declaration
      },
    },
    location: { protocol: 'http:' },
  }
  if (options.windowListeners) {
    const listeners = options.windowListeners
    sandbox.window.addEventListener = (type: string, handler: (event: unknown) => void) => {
      if (!listeners[type]) listeners[type] = []
      listeners[type].push(handler)
    }
    sandbox.window.removeEventListener = () => {}
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: CLIENT_PATH })
  const declaration = sandbox.__declaration
  assert.ok(declaration, 'client.js must call window.__ModuleLoader__.load')
  return declaration.factory((specifier: string) => {
    assert.equal(specifier, 'react')
    return React
  })
}

/** Desktop bridge handing out one lease per carrier and recording main-process shortcut subscribers. */
function desktopBridge(leases: string[], released: string[], subscribers: ((input: any) => void)[]) {
  return {
    protocolVersion: 1,
    browser: {
      acquire: async () => {
        const lease = 'lease-' + (leases.length + 1)
        leases.push(lease)
        return { lease, partition: 'persist:dsh-remote-go:' + lease }
      },
      release: async (lease: string) => {
        released.push(lease)
      },
    },
    keyboard: {
      subscribe(listener: (input: any) => void) {
        subscribers.push(listener)
        return () => {}
      },
    },
  }
}

/** Apply the plugin with a shortcuts service reachable through ctx.inject(['shortcuts'], ...). */
function applyWithShortcuts(plugin: any, options: { failRegister?: boolean } = {}) {
  const commands = new Map<string, any>()
  const registered: string[] = []
  let registerCalls = 0
  const shortcuts = {
    register(command: any) {
      registerCalls += 1
      registered.push(command.id)
      if (options.failRegister === true) throw new Error('Conflicting shortcut defaults: ' + command.id)
      if (commands.has(command.id)) throw new Error('Duplicate shortcut command: ' + command.id)
      commands.set(command.id, command)
      return () => {
        if (commands.get(command.id) === command) commands.delete(command.id)
      }
    },
  }
  const ctx: any = {
    effect(callback: () => unknown) {
      const dispose = callback()
      return dispose
    },
    get: () => null,
    locale: {
      register: () => () => {},
      bind: () => (key: string) => key,
      getSnapshot: () => ({ active: 'zh', revision: 1 }),
    },
    slots: {
      inject: (_key: string, callback: () => unknown) => {
        callback()
        return () => {}
      },
      register: () => () => {},
    },
    inject(deps: string[], callback: (scope: any) => void) {
      if (!deps.includes('shortcuts')) return
      callback({
        effect: ctx.effect,
        get: ctx.get,
        locale: ctx.locale,
        slots: ctx.slots,
        shortcuts,
      })
    },
  }
  plugin.apply(ctx)
  return { commands, registered, registerCount: () => registerCalls, shortcuts }
}

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

/** One desktop-capable page with a recording webview, like client.test.ts's takeoverPage. */
function takeoverPage(options: Record<string, any> = {}) {
  const doc: any = fakeDocument({ captionHeight: options.caption })
  const fetch = options.profileState
    ? async (url: string) => {
        if (String(url).endsWith('/state')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, state: options.profileState }) }
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
    : undefined
  const leases: string[] = []
  const released: string[] = []
  const subscribers: ((input: any) => void)[] = []
  const listeners = options.windowListeners || {}
  const local = loadClientPlugin({
    document: doc,
    desktop: options.desktop || desktopBridge(leases, released, subscribers),
    windowListeners: listeners,
    fetch,
  })
  const created: any[] = []
  const originalCreate = doc.createElement
  doc.createElement = (tag: string) => {
    const node = originalCreate(tag)
    if (tag === 'webview') {
      node.focusCalls = 0
      node.blurCalls = 0
      node.audioMuted = []
      node.focus = () => {
        node.focusCalls += 1
      }
      node.blur = () => {
        node.blurCalls += 1
      }
      node.matches = (selector: string) =>
        selector === 'webview[data-sidebar-browser-frame]'
          ? node.hasAttribute('data-sidebar-browser-frame')
          : selector === 'webview'
      node.setAudioMuted = (muted: boolean) => node.audioMuted.push(muted)
      node.loadURL = () => Promise.resolve()
      node.reload = () => {}
      node.calls = []
      node.executeJavaScript = (code: string) => {
        node.calls.push(code)
        return Promise.resolve('ok')
      }
      created.push(node)
    }
    return node
  }
  const emit = (input: Record<string, unknown>) => {
    for (const subscriber of subscribers) {
      subscriber({ revision: 'rev-1', control: false, alt: false, shift: false, meta: false, repeat: false, ...input })
    }
  }
  return { doc, local, created, listeners, emit }
}

const shortcutCalls = (view: any) => view.calls.filter((code: string) => code.includes('new KeyboardEvent'))
const payloadOf = (script: string) => JSON.parse(script.slice(script.indexOf('var p=') + 6, script.indexOf(';var e=')))
const dispatchHostKey = (
  listeners: Record<string, ((event: unknown) => void)[]>,
  target: unknown,
  code: string,
  key: string,
  mods: Record<string, boolean> = {},
) => {
  let prevented = false
  let stopped = false
  for (const handler of listeners.keydown || []) {
    handler({
      target,
      code,
      key,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      repeat: false,
      preventDefault: () => {
        prevented = true
      },
      stopImmediatePropagation: () => {
        stopped = true
      },
      ...mods,
    })
  }
  return { prevented, stopped }
}

test('remote browser chords register locally only while a desktop remote guest owns the keyboard', async () => {
  const { doc, local, created, emit } = takeoverPage({ caption: '40px', windowListeners: {} })
  const harness = applyWithShortcuts(local)
  try {
    assert.equal(harness.commands.size, 0, 'no capture registrations exist before a remote window is shown')
    await local.carrier.open({ hostId: 'h_a', url: CARRIER_URL })
    const viewA = created[0]
    assert.equal(harness.commands.size, 2, 'both browser chords are offered to the local shortcuts registry')
    const ctrlShiftT = harness.commands.get('remoteGo.forwardCtrlShiftT')
    const ctrlTab = harness.commands.get('remoteGo.forwardCtrlTab')
    assert.ok(ctrlShiftT && ctrlTab, 'both namespaced commands exist')
    assert.deepEqual(JSON.parse(JSON.stringify(ctrlShiftT.defaults)), {
      'desktop:windows': { code: 'KeyT', modifiers: ['primary', 'shift'] },
    })
    assert.deepEqual(JSON.parse(JSON.stringify(ctrlTab.defaults)), {
      'desktop:windows': { code: 'Tab', modifiers: ['primary'] },
    })
    assert.deepEqual(Object.keys(ctrlTab.defaults), ['desktop:windows'], 'only the Windows desktop profile is claimed')

    // Main-process capture (kind:'webview') relays both chords unchanged into the remote page.
    viewA.calls.length = 0
    emit({ kind: 'webview', frameName: 'lease-1', code: 'Tab', control: true })
    assert.equal(shortcutCalls(viewA).length, 1)
    assert.deepEqual(payloadOf(shortcutCalls(viewA).at(-1)), {
      key: 'Tab',
      code: 'Tab',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      repeat: false,
    })
    emit({ kind: 'webview', frameName: 'lease-1', code: 'KeyT', control: true, shift: true })
    assert.deepEqual(payloadOf(shortcutCalls(viewA).at(-1)), {
      key: 't',
      code: 'KeyT',
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
      repeat: false,
    })
    // Local-shell keyboard input is never relayed to the guest.
    emit({ kind: 'keyboard', frameName: '', code: 'Tab', control: true })
    emit({ kind: 'keyboard', frameName: '', code: 'KeyT', control: true, shift: true })
    assert.equal(shortcutCalls(viewA).length, 2, 'kind=keyboard is ignored')

    // Native-command route: the shell captured the chord while the main frame had focus; the local command runs.
    assert.equal(ctrlShiftT.resolve({}).status, 'handled')
    ctrlShiftT.resolve({}).run()
    assert.equal(shortcutCalls(viewA).length, 3)
    assert.equal(payloadOf(shortcutCalls(viewA).at(-1)).code, 'KeyT')
    assert.equal(payloadOf(shortcutCalls(viewA).at(-1)).shiftKey, true)
    assert.equal(payloadOf(shortcutCalls(viewA).at(-1)).altKey, false)
    assert.equal(ctrlTab.resolve({}).status, 'handled')
    ctrlTab.resolve({}).run()
    assert.equal(payloadOf(shortcutCalls(viewA).at(-1)).code, 'Tab')
    assert.equal(payloadOf(shortcutCalls(viewA).at(-1)).ctrlKey, true)

    // Local focus (dialog/input) disposes the registrations, so local DSH handles those keys as before.
    doc.listeners.focusin({ target: fakeNode('input') })
    assert.equal(harness.commands.size, 0, 'local focus removes the capture registrations')
    assert.ok(viewA.blurCalls > 0)
    assert.equal(viewA.audioMuted.at(-1), true)
    emit({ kind: 'webview', frameName: 'lease-1', code: 'Tab', control: true })
    assert.equal(shortcutCalls(viewA).length, 4, 'a focused local control keeps captured chords from the guest')

    // Window focus with focus fallen back to body returns the keyboard to the remote guest and re-registers.
    doc.activeElement = doc.body
    doc.listeners.focusin({ target: doc.body })
    assert.equal(harness.commands.size, 2, 'body focus hands ownership back to the active guest')
    assert.ok(viewA.focusCalls > 0)
    assert.equal(viewA.audioMuted.at(-1), false)
    const firstRegisterCount = harness.registerCount()

    // Re-showing the same carrier does not stack duplicate registrations.
    await local.carrier.open({ hostId: 'h_a', url: CARRIER_URL })
    assert.equal(harness.commands.size, 2)
    assert.equal(harness.registerCount(), firstRegisterCount, 'no second registration while already active')

    // Focusout with focus back on body (dialog removed without focusin on the guest) refocuses asynchronously.
    doc.listeners.focusin({ target: fakeNode('input') })
    assert.equal(harness.commands.size, 0)
    const focusBefore = viewA.focusCalls
    doc.activeElement = doc.body
    doc.listeners.focusout({ target: fakeNode('input') })
    await settle(10)
    assert.ok(viewA.focusCalls > focusBefore, 'focusout fallback refocuses the active guest')
    assert.equal(harness.commands.size, 2)

    // Hiding the carrier returns to the local page: registrations are disposed and never leak.
    local.carrier.hide()
    assert.equal(harness.commands.size, 0, 'hiding the carrier disposes both registrations')
    local.carrier.hide()
    assert.equal(harness.commands.size, 0, 'hiding twice is idempotent')
    await local.carrier.open({ hostId: 'h_a', url: CARRIER_URL })
    assert.equal(harness.commands.size, 2, 'showing again registers again')
    await local.carrier.close()
    assert.equal(harness.commands.size, 0, 'closing disposes both registrations')
  } finally {
    await local.carrier.close()
  }
})

test('a conflicting shortcut registration never breaks opening or focusing a remote guest', async () => {
  const { doc, local, created } = takeoverPage({ caption: '40px', windowListeners: {} })
  const harness = applyWithShortcuts(local, { failRegister: true })
  try {
    await local.carrier.open({ hostId: 'h_a', url: CARRIER_URL })
    assert.ok(created[0], 'the carrier still opens')
    assert.equal(harness.commands.size, 0, 'no half-registered command remains after a conflict')
    doc.listeners.focusin({ target: created[0] })
    assert.equal(harness.commands.size, 0)
  } finally {
    await local.carrier.close()
  }
})

test('Ctrl+T maps to Ctrl+Alt+T only when the remote profile registers browser.new', async () => {
  const state = {
    hosts: [
      { id: 'h_a', remote: { profile: 'web' } },
      { id: 'h_b', remote: { profile: 'desktop' } },
    ],
  }
  const listeners: Record<string, ((event: unknown) => void)[]> = {}
  const { doc, local, created, emit } = takeoverPage({
    caption: '40px',
    windowListeners: listeners,
    profileState: state,
  })
  applyWithShortcuts(local)
  try {
    await local.carrier.open({ hostId: 'h_a', url: CARRIER_URL })
    await settle(30)
    const viewA = created[0]
    viewA.calls.length = 0
    // Remote Web profile has no browser.new: Ctrl+T is never translated to Ctrl+Alt+T.
    emit({ kind: 'webview', frameName: 'lease-1', code: 'KeyT', control: true })
    assert.equal(shortcutCalls(viewA).length, 1, 'Ctrl+T is still relayed unchanged')
    const unmapped = payloadOf(shortcutCalls(viewA).at(-1))
    assert.equal(unmapped.code, 'KeyT')
    assert.equal(unmapped.altKey, false, 'no Ctrl+Alt+T dispatch without remote browser.new')
    assert.equal(unmapped.ctrlKey, true)
    assert.equal(unmapped.shiftKey, false)

    // Host DOM route (window keydown capture) behaves the same: unchanged Ctrl+T, never Ctrl+Alt+T.
    viewA.calls.length = 0
    dispatchHostKey(listeners, doc.body, 'KeyT', 't')
    assert.equal(shortcutCalls(viewA).length, 1)
    assert.equal(payloadOf(shortcutCalls(viewA).at(-1)).altKey, false, 'host route does not invent Alt')

    // A remote running the desktop profile has browser.new: the DSH Web binding Ctrl+Alt+T is used.
    await local.carrier.open({ hostId: 'h_b', url: 'http://127.0.0.1:43210/?token=b' })
    await settle(30)
    const viewB = created[1]
    viewB.calls.length = 0
    emit({ kind: 'webview', frameName: 'lease-2', code: 'KeyT', control: true })
    assert.equal(shortcutCalls(viewB).length, 1)
    const mapped = payloadOf(shortcutCalls(viewB).at(-1))
    assert.equal(mapped.code, 'KeyT')
    assert.equal(mapped.altKey, true, 'desktop profile remote maps Ctrl+T to browser.new')
    assert.equal(mapped.ctrlKey, true)
  } finally {
    await local.carrier.close()
  }
})

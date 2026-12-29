// client/src/carrier-overlay.ts - show/reveal/hide/dispose/close for the carrier overlay (9b 11/11); after carrier-intents.ts, before key-picker.ts.
/** Remove one browser frame: its guard, its last navigation and its root. */
function disposeWebCarrier(entry: CarrierEntry) {
  stopCarrierInstall(entry)
  stopTitleBridge(entry)
  if (entry.loadGuard) entry.loadGuard.dispose()
  try {
    entry.frame.src = 'about:blank'
  } catch (_error) {
    // swallow-ok: the frame may already be detached; removing its root below is the cleanup
  }
  if (entry.root.parentNode !== null) entry.root.parentNode.removeChild(entry.root)
}
interface CarrierShowResult {
  ok: boolean
  reason?: string
  reused?: boolean
}
/** Show one host's window, warming it on first visit: creation is async, so `wanted` makes the last request win. */
async function showOverlay(options: CarrierShowOptions): Promise<CarrierShowResult> {
  const hostId = typeof options.hostId === 'string' ? options.hostId : ''
  installCarrierShortcutForwarder()
  carrierPool.wanted = hostId
  return whenCarrierIdle(() => showOverlayNow(hostId, options))
}
/** One display frame, or 60 ms: a reveal must not wait on a page that will not paint. */
function nextLocalFrame(): Promise<boolean> {
  const frame = new Promise<boolean>((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve(true))
  })
  return withTimeout(frame, 60).then((framed) => framed === true)
}
/** Resolves true once the guest painted a frame: a hidden `<webview>` does not paint, so a reveal waits for it. */
// The guest answers 'no-raf' when it has no frame callback: its document is there, so that counts as painted.
function waitForGuestPaint(entry: MaybeCarrier, timeoutMs: number): Promise<boolean> {
  if (guestView(entry) === null) return Promise.resolve(false)
  const painted = Promise.resolve()
    .then(() => runGuestScript(entry, GUEST_PAINT_SCRIPT, ''))
    .then((value) => value === 'ok' || value === 'no-raf')
  return withTimeout(painted, timeoutMs).then((paintedNow) => paintedNow === true)
}
/** Move keyboard focus into the guest that is now the active host: its shortcut handlers own the keys. */
function focusCarrierGuest(entry: CarrierEntry) {
  try {
    if (entry.kind === 'desktop') {
      if (entry.view && typeof entry.view.focus === 'function') entry.view.focus()
      // A click that opened the switcher menu may restore focus to the row after the click handler returns.
      // Focus once more on the next task so the guest webContents, not the local shell, owns the next key.
      if (typeof setTimeout === 'function') {
        setTimeout(() => {
          if (carrierPool.current !== entry.hostId) return
          try {
            if (entry.view && typeof entry.view.focus === 'function') entry.view.focus()
          } catch (_error) {
            // swallow-ok: the guest was replaced or detached while the focus handoff was queued
          }
        }, 0)
      }
      return
    }
    if (!entry.frame) return
    if (typeof entry.frame.focus === 'function') entry.frame.focus()
    if (entry.frame.contentWindow && typeof entry.frame.contentWindow.focus === 'function') {
      entry.frame.contentWindow.focus()
    }
  } catch (_error) {
    // swallow-ok: a detached or hidden guest cannot take focus; the next switch retries
  }
}
/** Dispatch one host-level DSH shortcut to the active remote guest (desktop webview). */
function forwardCarrierShortcut(entry: CarrierEntry, event: KeyboardEvent): boolean {
  if (entry.kind !== 'desktop' || guestView(entry) === null) return false
  const ctrl = event.ctrlKey === true || event.metaKey === true
  if (!ctrl) return false
  // The remote DSH is a Web page: its Windows defaults bind the common shortcuts with Alt (search is
  // Ctrl+Alt+K), while the local Desktop app binds them without Alt. Translate the shared ones so a
  // host-side key that escaped the guest still reaches the same remote action.
  let alt = event.altKey === true
  if (event.ctrlKey === true && !alt && event.shiftKey !== true) {
    if (
      event.code === 'KeyK' ||
      event.code === 'KeyN' ||
      event.code === 'KeyB' ||
      event.code === 'Comma' ||
      event.code === 'KeyT'
    ) {
      alt = true
    }
  }
  const payload = {
    key: event.key,
    code: event.code,
    ctrlKey: ctrl,
    altKey: alt,
    shiftKey: event.shiftKey === true,
    metaKey: event.metaKey === true,
    repeat: event.repeat === true,
  }
  fireGuestScript(
    entry,
    '(function(){var p=' +
      JSON.stringify(payload) +
      ';var e=new KeyboardEvent("keydown",{key:p.key,code:p.code,ctrlKey:p.ctrlKey,altKey:p.altKey,shiftKey:p.shiftKey,metaKey:p.metaKey,repeat:p.repeat,bubbles:true,cancelable:true,composed:true});(document.activeElement||document.body||document.documentElement).dispatchEvent(e)})()',
  )
  return true
}
function onHostShortcutKey(event: KeyboardEvent) {
  const entry = shownCarrier()
  if (entry === null) return
  const target = event.target as (Element & { closest?: (selector: string) => Element | null }) | null
  if (target && entry.root && typeof entry.root.contains === 'function' && entry.root.contains(target)) return
  // Host dialogs, inputs and menus keep their own keyboard handling.
  if (
    target &&
    target !== document.body &&
    target !== document.documentElement &&
    typeof target.closest === 'function' &&
    target.closest(
      'input,textarea,select,[contenteditable="true"],[contenteditable=""],[role="dialog"],button,a,[role="menu"],[data-drg-host-row]',
    )
  ) {
    return
  }
  if (!forwardCarrierShortcut(entry, event)) return
  event.preventDefault()
  event.stopImmediatePropagation()
}
let carrierShortcutForwarderInstalled = false
function installCarrierShortcutForwarder() {
  if (carrierShortcutForwarderInstalled) return
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  carrierShortcutForwarderInstalled = true
  window.addEventListener('keydown', onHostShortcutKey as EventListener, true)
  // Activation of the DSH window (titlebar click, Alt+Tab, restoring from minimized) puts DOM focus on the
  // shell again. Hand it back to the active remote guest, unless the shell is showing its own dialog.
  window.addEventListener('focus', () => {
    const entry = shownCarrier()
    if (entry === null) return
    try {
      const active = document.activeElement
      if (
        active &&
        active !== document.body &&
        active !== document.documentElement &&
        active !== entry.view &&
        active !== entry.frame
      )
        return
    } catch (_error) {
      return
    }
    focusCarrierGuest(entry)
  })
}
/** Give focus back to the local DSH page when the remote host stops being the active one. */
function blurCarrierGuest(entry: CarrierEntry) {
  try {
    if (entry.kind === 'desktop') {
      if (entry.view && typeof entry.view.blur === 'function') entry.view.blur()
      return
    }
    if (!entry.frame) return
    if (entry.frame.contentWindow && typeof entry.frame.contentWindow.blur === 'function') {
      entry.frame.contentWindow.blur()
    }
    if (typeof entry.frame.blur === 'function') entry.frame.blur()
  } catch (_error) {
    // swallow-ok: a detached frame cannot hold focus anyway
  }
}
function markCarrierReady(entry: MaybeCarrier) {
  if (entry === null || entry === undefined) return
  entry.ready = true
  const waiters = Array.isArray(entry.readyWaiters) ? entry.readyWaiters : []
  entry.readyWaiters = []
  for (const resolve of waiters) resolve(true)
}
function waitForCarrierReady(entry: CarrierEntry, timeoutMs: number): Promise<boolean> {
  if (entry.ready === true) return Promise.resolve(true)
  const ready = new Promise<boolean>((resolve) => {
    entry.readyWaiters.push(resolve)
  })
  return withTimeout(ready, timeoutMs).then((readyNow) => readyNow === true)
}
/** Reveal without the empty frame: a hidden guest has no surface, so it starts transparent and then turns opaque. */
// The browser frame keeps its last frame; a reveal that lost its turn leaves the carrier hidden.
async function revealCarrier(entry: CarrierEntry) {
  const token = (entry.revealToken ?? 0) + 1
  entry.revealToken = token
  entry.root.style.display = ''
  entry.root.style.opacity = '0'
  entry.root.style.pointerEvents = 'none'
  focusCarrierGuest(entry)
  await nextLocalFrame()
  await entry.backend.waitReady(entry)
  await nextLocalFrame()
  if (entry.revealToken !== token || carrierPool.current !== entry.hostId) return
  entry.root.style.pointerEvents = ''
  entry.root.style.opacity = ''
  focusCarrierGuest(entry)
}
async function showOverlayNow(hostId: string, options: CarrierShowOptions): Promise<CarrierShowResult> {
  const url = typeof options.url === 'string' ? options.url : ''
  let entry = carrierOf(hostId)
  const reused = entry !== null
  const surface = entry === null ? carrierSurface() : entry.kind
  let navigatedRev: number | null = null
  if (entry === null) {
    if (surface === null) return { ok: false, reason: 'acquire-failed' }
    if (!acceptsCarrierUrl(surface, url)) return { ok: false, reason: 'bad-url' }
    entry = await createCarrier(hostId, url, options.message, options)
    if (entry === null) return { ok: false, reason: 'acquire-failed' }
    navigatedRev = options.viewRev
    if (carrierPool.wanted !== hostId) {
      await disposeCarrier(entry)
      return { ok: false, reason: 'superseded' }
    }
  } else if (
    url !== '' &&
    (entry.url !== url || (Number.isInteger(options.viewRev) && entry.viewRev !== options.viewRev)) &&
    acceptsCarrierUrl(entry.kind, url)
  ) {
    await entry.backend.load(entry, url)
    navigatedRev = options.viewRev
  }
  if (typeof options.message === 'string' && options.message !== '') entry.notDshMessage = options.message
  if (carrierPool.wanted !== hostId) return { ok: false, reason: 'superseded' }
  if (navigatedRev !== null && Number.isInteger(navigatedRev)) entry.viewRev = navigatedRev
  if (reused && entry.kind === 'desktop' && entry.failed === true) {
    entry.failed = false
    try {
      entry.view.reload()
    } catch (_error) {
      // swallow-ok: the guest may already be gone; reload is a best-effort retry
    }
  }
  for (const other of carrierPool.entries) {
    if (other === entry) continue
    other.root.style.display = 'none'
    blurCarrierGuest(other)
    // Only the visible frame owns the tab: a warm hidden guest must not rename the local page.
    if (other.kind === 'web') stopTitleBridge(other)
  }
  carrierPool.entries = [entry, ...carrierPool.entries.filter((item) => item !== entry)]
  const alreadyShown = carrierPool.current === hostId && entry.root.style.display !== 'none'
  carrierPool.current = hostId
  if (entry.kind === 'web') startTitleBridge(entry)
  if (alreadyShown) {
    entry.root.style.pointerEvents = ''
    entry.root.style.opacity = ''
  } else {
    revealCarrier(entry).catch(() => {})
  }
  ownCaptionBand(entry, entry.captionApplied === true)
  updateSwitcher({ current: hostId })
  if (entry.rowInstalled === true) {
    pushGuestHostRow()
    if (typeof entry.backend.poll === 'function') entry.backend.poll(entry)
  }
  return { ok: true, reused }
}
/** Hide every carrier but keep it warm, so coming back to it needs no load at all. */
function hideOverlays() {
  carrierPool.wanted = null
  if (carrierPool.current === null) return
  const current = shownCarrier()
  if (current) blurCarrierGuest(current)
  stopHostRowPoll()
  for (const entry of carrierPool.entries) {
    entry.root.style.display = 'none'
    if (entry.kind === 'web') stopTitleBridge(entry)
  }
  carrierPool.current = null
  restoreLocalTitle()
  ownCaptionBand(null, false)
}
/** Set by the overlay host: a disposed carrier invalidates the launch URL kept for it. */
let onCarrierDisposed: ((hostId: string) => void) | null = null
/** Tear a carrier down: stop retries, hand the band back, release the guest then the lease; safe if never pooled. */
async function disposeCarrier(entry: MaybeCarrier) {
  if (entry === null || entry === undefined) return
  stopCarrierInstall(entry)
  if (carrierPool.poll === entry) stopHostRowPoll()
  carrierPool.entries = carrierPool.entries.filter((item) => item !== entry)
  // The window that filled the page is going away, so the local page is next and the row has to follow here as well.
  // React state cannot clear it: a disconnect arrives through a subscription whose closure holds the target from mount.
  const wasShown = carrierPool.current === entry.hostId
  if (wasShown) blurCarrierGuest(entry)
  if (wasShown) {
    carrierPool.current = null
    ownCaptionBand(null, false)
  }
  if (entry.kind === 'web') stopTitleBridge(entry)
  // The window that filled the page is gone: hand the local title back before the guest teardown (unless another
  // carrier already restored it).
  if (wasShown) restoreLocalTitle()
  await entry.backend.dispose(entry)
  // The launch URL for this host is one-shot and its tunnel is gone: keep no copy of it.
  if (typeof onCarrierDisposed === 'function') onCarrierDisposed(entry.hostId)
  if (wasShown) updateSwitcher({ current: 'local' })
}
/** Hand one desktop guest back to the shell: injected row, DOM, then the lease itself. */
async function disposeDesktopCarrier(entry: CarrierEntry) {
  stopDesktopSessionTitles(entry)
  await flushDesktopUiState(entry)
  if (typeof entry.windowOpenOff === 'function') {
    try {
      entry.windowOpenOff()
    } catch (_error) {
      // swallow-ok: the shell may already have dropped the lease's listener
    }
    entry.windowOpenOff = null
  }
  if (entry.rowInstalled === true) fireGuestScript(entry, 'window.__drgHostRow && window.__drgHostRow.destroy()')
  if (entry.root.parentNode !== null) entry.root.parentNode.removeChild(entry.root)
  const bridge = desktopBrowserBridge()
  if (bridge !== null && entry.lease !== null) {
    try {
      await bridge.release(entry.lease)
    } catch (_error) {
      // swallow-ok: a lease the shell already dropped is already released
    }
  }
}
async function closeCarrier(hostId: string) {
  const entry = carrierOf(hostId)
  if (entry !== null) await disposeCarrier(entry)
}
async function closeOverlay() {
  stopHostRowPoll()
  const hosts = carrierPool.entries.map((entry) => entry.hostId)
  const current = shownCarrier()
  if (current) blurCarrierGuest(current)
  // Closing the whole window releases every guest, so none of them may keep the tab title (issue #94).
  for (const entry of carrierPool.entries) if (entry.kind === 'web') stopTitleBridge(entry)
  restoreLocalTitle()
  carrierPool.current = null
  ownCaptionBand(null, false)
  if (captionStateWatcher !== null) {
    captionStateWatcher.disconnect()
    captionStateWatcher = null
  }
  for (const hostId of hosts) await closeCarrier(hostId)
}

// client/src/carrier-desktop.ts - createDesktopCarrier, the guest backend (9b 8/11); after carrier-caption.ts, before carrier-web.ts.
/** Electron's `<webview>` has `loadURL`, but `lib.dom` only types the tag; declare the shape here, not as `any`. */
interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>
  /** Electron's guest-eval channel: the only way into the framed page's own script. */
  executeJavaScript<T = unknown>(code: string): Promise<T>
  /** Reload the committed document (a failed main-frame load is retried through this). */
  reload(): void
}
/** The guest's `did-fail-load` event; a sub-resource failure carries a negative `errorCode`. */
interface WebviewLoadFailure extends Event {
  isMainFrame?: boolean
  errorCode?: number
}
/** One desktop guest; the pool keeps it warm, so the fields a later frame mutates live on the shared `CarrierEntry`. */
interface DesktopCarrierEntry extends CarrierEntry {
  kind: 'desktop'
  backend: CarrierBackend
  hostId: string
  lease: string
  root: HTMLElement
  view: WebviewElement
  grip: HTMLElement | null
  caption: { height: number } | null
  captionApplied: boolean
  sidebarCollapsed: boolean | null
  sidebarStart: string
  url: string
  rowInstalled: boolean
  failed: boolean
  timer: number | null
  ready: boolean
  readyWaiters: ((value: boolean) => void)[]
  revealToken: number
  installAttempts?: number
  /** Remote UI snapshot persistence: poll timer, last sent canonical JSON, reload once after hydration. */
  uiStateTimer?: TimerHandle | null
  uiStateLast?: string
  uiStateBusy?: boolean
  uiStateSavePromise?: Promise<unknown> | null
  uiStateRestoring?: boolean
  uiStateReloads?: number
}
const UI_STATE_POLL_MS = 500
function canonicalUiState(entries: Record<string, string>): string {
  const sorted: Record<string, string> = {}
  for (const key of Object.keys(entries).sort()) sorted[key] = entries[key]
  return JSON.stringify(sorted)
}
/** Queue one save per host, ignoring unchanged snapshots; a failed write leaves the next poll free to retry. */
function queueDesktopUiStateSave(entry: DesktopCarrierEntry, entries: Record<string, string> | null) {
  if (entries === null) return
  const serialized = canonicalUiState(entries)
  if (entry.uiStateLast === serialized) return
  entry.uiStateLast = serialized
  const save = (entry.uiStateSavePromise || Promise.resolve())
    .then(() => api.saveUiState(entry.hostId, entries))
    .catch(() => {
      if (entry.uiStateLast === serialized) entry.uiStateLast = ''
    })
  entry.uiStateSavePromise = save
}
function stopDesktopUiStatePoll(entry: DesktopCarrierEntry) {
  if (entry.uiStateTimer !== null && entry.uiStateTimer !== undefined && typeof clearInterval === 'function') {
    clearInterval(entry.uiStateTimer)
  }
  entry.uiStateTimer = null
}
/** Read the guest snapshot through the injected wrapper and persist it when it changed. */
async function pollDesktopUiState(entry: DesktopCarrierEntry) {
  if (entry.uiStateBusy === true) return
  entry.uiStateBusy = true
  try {
    const raw = await runGuestScript(entry, DESKTOP_UI_STATE_READ_SCRIPT, '')
    queueDesktopUiStateSave(entry, uiStateEntriesOf(raw))
  } finally {
    entry.uiStateBusy = false
  }
}
async function startDesktopUiStatePoll(entry: DesktopCarrierEntry) {
  if (entry.uiStateBusy === true) return
  entry.uiStateBusy = true
  let snapshot = ''
  try {
    snapshot = await runGuestScript(entry, DESKTOP_UI_STATE_CAPTURE_SCRIPT, '')
  } finally {
    entry.uiStateBusy = false
  }
  let parsed: unknown = null
  try {
    parsed = typeof snapshot === 'string' && snapshot !== '' ? JSON.parse(snapshot) : null
  } catch (_error) {
    parsed = null
  }
  if (parsed && typeof parsed === 'object') {
    const record = parsed as { snapshot?: unknown }
    queueDesktopUiStateSave(entry, uiStateEntriesOf(record.snapshot))
  }
  stopDesktopUiStatePoll(entry)
  if (typeof setInterval !== 'function') return
  entry.uiStateTimer = setInterval(() => {
    void pollDesktopUiState(entry)
  }, UI_STATE_POLL_MS)
  unrefTimer(entry.uiStateTimer)
}
/** Save the guest's latest state before a navigation or teardown removes the document. */
async function flushDesktopUiState(entry: MaybeCarrier) {
  if (!entry || entry.kind !== 'desktop') return
  const desktop = entry as DesktopCarrierEntry
  stopDesktopUiStatePoll(desktop)
  const raw = await runGuestScript(desktop, DESKTOP_UI_STATE_READ_SCRIPT, '')
  queueDesktopUiStateSave(desktop, uiStateEntriesOf(raw))
  try {
    await desktop.uiStateSavePromise
  } catch (_error) {
    // swallow-ok: teardown continues even when the last state request fails
  }
}
/** Restore the saved snapshot into the guest; if it changed storage, reload once so DSH boots from the restored keys. */
async function hydrateDesktopUiState(entry: DesktopCarrierEntry) {
  if (entry.uiStateRestoring === true) return
  entry.uiStateRestoring = true
  try {
    const saved = await api.getUiState(entry.hostId).catch((): UiStateView | null => null)
    if (entry.uiStateReloads === undefined) entry.uiStateReloads = 0
    const snapshot = saved ? saved.entries : null
    if (snapshot !== null) {
      const changed = await runGuestScript(entry, desktopUiStateRestoreScript(snapshot), false)
      if (changed === true && (entry.uiStateReloads || 0) < 1) {
        entry.uiStateReloads = (entry.uiStateReloads || 0) + 1
        try {
          entry.view.reload()
        } catch (_error) {
          // swallow-ok: a detached guest is already gone; polling below still starts on the current document
        }
        return
      }
    }
    await startDesktopUiStatePoll(entry)
  } finally {
    entry.uiStateRestoring = false
  }
}
async function createDesktopCarrier(
  hostId: string,
  url: string,
  message: unknown,
  options: CarrierShowOptions,
): Promise<DesktopCarrierEntry | null> {
  const bridge = desktopBrowserBridge()
  if (bridge === null) return null
  let reservation = null
  try {
    reservation = await bridge.acquire('dsh-remote-go:' + (hostId || 'host'))
  } catch (_error) {
    return null
  }
  if (!reservation || typeof reservation.lease !== 'string' || typeof reservation.partition !== 'string') return null
  if (reservation.lease === '') return null
  const caption = desktopCaption()
  if (caption !== null) watchCaptionState()
  // A guest taught the desktop layout reserves the caption band itself, so the carrier covers the whole window.
  // Without a band to mirror (the Web build, a macOS window) the guest starts below it: those clicks belong to the OS.
  const top = caption === null ? CAPTION_FALLBACK_HEIGHT + 'px' : '0px'
  const geometry = 'position:fixed;left:0;right:0;bottom:0;top:' + top + ';z-index:2147483000'
  const { root, style, errorLayer } = createCarrierShell(hostId, geometry, message, options.localLabel)
  // A guest over the band loses the window drag (Electron ignores app regions there), so this strip hands it back.
  // The guest's fixed caption controls sit left of it, and the shell's caption menus paint above the whole carrier.
  let grip = null
  if (caption !== null) {
    grip = document.createElement('div')
    grip.className = 'drg-carrier-grip'
    grip.setAttribute('data-testid', 'remote-overlay-grip')
    grip.style.cssText =
      'position:absolute;left:' +
      CAPTION_GRIP_LEFT +
      'px;right:0;top:0;height:' +
      caption.height +
      'px;z-index:1;-webkit-app-region:drag'
  }
  // The file's only assertion: `lib.dom` types the tag as `HTMLElement`; `WebviewElement` adds the member it calls.
  const view = document.createElement('webview') as WebviewElement
  view.className = 'drg-carrier-view'
  view.setAttribute('name', String(reservation.lease))
  view.setAttribute('partition', String(reservation.partition))
  view.setAttribute('allowpopups', '')
  // A focusable guest keeps the remote page as the active keyboard owner after a host switch.
  view.setAttribute('tabindex', '0')
  // The DSH desktop main process relays captured desktop shortcuts as preload keyboard events whose owner filter
  // looks for this marker plus the lease name. The renderer's own native adapter checks matches() in the main
  // world (the preload sees its isolated world's native matches), so hiding only that selector keeps the local
  // DSH command registry from acting on shortcuts that belong to the remote guest.
  view.setAttribute('data-sidebar-browser-frame', 'drg-remote-go')
  try {
    if (typeof view.matches === 'function') {
      const nativeMatches = view.matches.bind(view)
      view.matches = (selector: string) =>
        selector === 'webview[data-sidebar-browser-frame]' ? false : nativeMatches(selector)
    }
  } catch (_error) {
    // swallow-ok: an element without an overridable matches() still relies on the shell's own ownership check
  }
  view.setAttribute('src', 'about:blank#' + String(reservation.lease))
  // Built before any listener, so an event fired during the append cannot read this binding in its temporal dead zone.
  const entry: DesktopCarrierEntry = {
    ...idleCarrierState(),
    kind: 'desktop',
    backend: DESKTOP_CARRIER,
    hostId,
    lease: String(reservation.lease),
    root,
    view,
    grip,
    caption,
    captionApplied: false,
    sidebarCollapsed: null,
    sidebarStart: '',
    url,
    failed: false,
  }
  let navigated = false
  let readyCount = 0
  view.addEventListener('dom-ready', () => {
    readyCount += 1
    if (entry.view !== view) return
    if (readyCount === 1) {
      if (navigated) return
      navigated = true
      view.loadURL(entry.url).catch(() => {})
      return
    }
    // The committed remote document: restore saved UI state before DSH reads it, reloading once when needed.
    void hydrateDesktopUiState(entry)
  })
  // Every committed navigation drops the injected marker: re-apply it before the first paint and forget the old rail.
  view.addEventListener('dom-ready', () => {
    if (entry.view !== view) return
    applyGuestSidebar(entry, null)
    applyGuestCaption(entry).then((applied) => {
      if (entry.view !== view) return
      syncCarrierCaption(entry, applied)
    })
  })
  view.addEventListener('did-stop-loading', () => {
    if (entry.view !== view) return
    errorLayer && hideCarrierError(errorLayer)
    entry.failed = false
    // The document is there: a switch waiting for it may show the guest from here on.
    markCarrierReady(entry)
    // Re-install after every load stop: a reload wipes the injected DOM, so installing once leaves the window bare.
    // Both scripts are idempotent, and the caption must land before the row measures the sidebar it enters.
    applyGuestCaption(entry)
      .then(async (applied) => {
        if (entry.view !== view) return false
        syncCarrierCaption(entry, applied)
        // A guest that reserved the band also owns the caption menubar's inset: learn its rail before the row lands.
        await installSidebarMirror(entry)
        if (entry.view !== view) return false
        return installHostRow(entry)
      })
      .then(async (live) => {
        if (entry.view !== view) return
        // The download and capability bridges are independent of the row's target: install them even collapsed.
        const tools = await installGuestTools(entry)
        if (entry.view !== view) return
        const capabilities = await installCapabilityBridge(entry)
        if (entry.view !== view) return
        await installGuestFocus(entry)
        if (entry.view !== view) return
        syncCarrierGuestFocus(entry)
        // Recovered titles are optional: start the backfill after the bridges, never block the row on it.
        startDesktopSessionTitles(entry)
        // Each committed document is a fresh install attempt; a sidebar that is not mounted yet retries with backoff.
        entry.installAttempts = 0
        if (!live || !tools || !capabilities) scheduleCarrierInstall(entry)
        if (carrierPool.current === entry.hostId) startHostRowPoll(entry)
      })
  })
  view.addEventListener('did-fail-load', (event: WebviewLoadFailure) => {
    if (entry.view !== view) return
    // A main-frame failure is reported (a blank window otherwise); sub-resource failures (errorCode -3) stay silent.
    const isMainFrame = !event || event.isMainFrame !== false
    const aborted = event && (event.errorCode === -3 || event.errorCode === undefined)
    if (!isMainFrame || aborted) return
    entry.failed = true
    showCarrierError(errorLayer)
    // The failure line is the page now: show it rather than wait for a frame, and hand the caption band back.
    markCarrierReady(entry)
    syncCarrierCaption(entry, false)
  })
  // Every new-window request the desktop shell refuses (window.open, target=_blank, modified clicks)
  // reaches its owner through this lease-scoped listener. Route web URLs to the Windows browser here.
  const tellBlocked = () => {
    const text = typeof switcher.translate === 'function' ? switcher.translate('externalLinkBlocked') : ''
    if (text !== '' && typeof switcher.notice === 'function') switcher.notice(text)
  }
  try {
    if (typeof bridge.onOpenRequested === 'function') {
      entry.windowOpenOff = bridge.onOpenRequested(entry.lease, (url) => {
        if (entry.view !== view) return
        const safe = externalUrlOf(url)
        if (safe === null) {
          tellBlocked()
          return
        }
        // Same-origin remote routes stay inside the framed app instead of becoming a loose browser tab.
        try {
          const remoteOrigin = new URL(entry.url).origin
          if (new URL(safe).origin === remoteOrigin) return
        } catch (_error) {
          // swallow-ok: an unparsable carrier URL cannot prove same-origin, so the validated link opens
        }
        if (openExternalUrl(safe) !== 'opened') {
          tellBlocked()
        }
      })
    }
  } catch (_error) {
    // swallow-ok: a shell without the listener still has the injected window.open and anchor capture
  }
  root.append(style, view, errorLayer)
  if (grip !== null) root.append(grip)
  document.body.appendChild(root)
  return entry
}

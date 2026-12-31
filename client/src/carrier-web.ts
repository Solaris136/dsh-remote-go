// client/src/carrier-web.ts - createWebCarrier/webWindow/onWebFrameLoad/scheduleCarrierInstall, the framed backend (9b 9/11); after carrier-desktop.ts, before carrier-intents.ts.
/** No guest seat in the browser build: the remote page is framed on this origin and proxied to the host's tunnel. */
// Same origin lets the row and file bridge be injected, and is why the frame never leaves the view prefix.
function createWebCarrier(hostId: string, url: string, message: unknown, options: CarrierShowOptions): CarrierEntry {
  // A frame that never loads would be blank: the shell's error layer says why, with a way back to the local page.
  const geometry = 'position:fixed;left:0;right:0;top:0;bottom:0;z-index:2147483000'
  const { root, style, errorLayer } = createCarrierShell(hostId, geometry, message, options.localLabel)
  const frame = document.createElement('iframe')
  frame.className = 'drg-carrier-view drg-carrier-frame'
  frame.setAttribute('data-testid', 'remote-frame')
  frame.setAttribute('title', 'Remote DSH')
  // No sandbox: it would sever the same-origin access this backend needs; `allow` only narrows what the page may use.
  // That is clipboard, the voice input's microphone, fullscreen, and the account login's popup.
  frame.setAttribute('allow', 'clipboard-read; clipboard-write; microphone; fullscreen; popups')
  frame.setAttribute('referrerpolicy', 'no-referrer')
  const entry: CarrierEntry = {
    ...idleCarrierState(),
    kind: 'web',
    backend: WEB_CARRIER,
    hostId,
    root,
    frame,
    url,
    errorLayer,
    installAttempts: 0,
    installTimer: null,
    loadGuard: null,
    notDshMessage: typeof message === 'string' ? message : '',
  }
  frame.addEventListener('load', () => onWebFrameLoad(entry))
  root.append(style, frame, errorLayer)
  document.body.appendChild(root)
  entry.loadGuard = createLoadGuard(CARRIER_LOAD_TIMEOUT_MS, () => {
    if (!carrierPool.entries.includes(entry) || entry.ready === true) return
    showCarrierError(entry.errorLayer)
    markCarrierReady(entry)
  })
  frame.src = url
  entry.loadGuard.arm()
  return entry
}
/** The frame's own window, when it is same-origin: reading a cross-origin frame's document throws, so that is `null`. */
function webWindow(entry: CarrierEntry): Window | null {
  try {
    const win = entry.frame && entry.frame.contentWindow
    if (!win) return null
    void win.document
    return win
  } catch (_error) {
    return null
  }
}
/** How often the framed document is re-inspected: the guest SPA can replace its `<title>` on navigation, and an
 * observer installed on the old node dies with it. One second is invisible to a user and cheap on a static title. */
const REMOTE_TITLE_POLL_MS = 1000
/** The parent title the local window had before a remote frame took over; restored when the local page is back. */
let localTitleBeforeRemote: string | null = null
/** The one carrier whose guest currently owns the tab title. */
let titleBridgeEntry: CarrierEntry | null = null
function documentTitleOf(win: Window | null): string {
  try {
    const title = win && win.document ? win.document.title : ''
    return typeof title === 'string' ? title.trim() : ''
  } catch (_error) {
    // swallow-ok: a cross-origin or detached document has no readable title
    return ''
  }
}
function rememberLocalTitle() {
  if (localTitleBeforeRemote !== null || typeof document === 'undefined') return
  localTitleBeforeRemote = typeof document.title === 'string' ? document.title : ''
}
/** Hand the tab back to the local page. A local title the shell already restored stays authoritative. */
function restoreLocalTitle() {
  const saved = localTitleBeforeRemote
  localTitleBeforeRemote = null
  if (saved === null || saved === '' || typeof document === 'undefined' || document.title === saved) return
  document.title = saved
}
/** Copy the guest's title onto the parent document; only the carrier currently filling the window may do so. */
function syncRemoteTitle(entry: MaybeCarrier) {
  if (entry === null || entry === undefined || carrierPool.current !== entry.hostId) return
  const title = documentTitleOf(webWindow(entry))
  if (title === '' || typeof document === 'undefined' || document.title === title) return
  document.title = title
}
/** Watch the current `<title>` node; a replaced node (SPA document swap) is re-attached by the poll. */
function attachTitleObserver(entry: CarrierEntry) {
  const win = webWindow(entry)
  if (win === null) return
  let node: HTMLTitleElement | null = null
  try {
    node = win.document.querySelector('title')
  } catch (_error) {
    // swallow-ok: a document that is navigating away has no readable title yet
    return
  }
  if (!node || entry.titleNode === node) return
  try {
    if (entry.titleObserver) entry.titleObserver.disconnect()
  } catch (_error) {
    // swallow-ok: disconnecting an observer whose document is gone is a no-op
  }
  entry.titleNode = node
  if (typeof MutationObserver !== 'function') return
  try {
    const observer = new MutationObserver(() => syncRemoteTitle(entry))
    observer.observe(node, { childList: true, subtree: true, characterData: true })
    entry.titleObserver = observer
  } catch (_error) {
    // swallow-ok: observing a node from a disappearing document is an enhancement, the poll still runs
  }
}
/** The local SessionTitle effect keeps writing `document.title` on session changes. While a remote frame owns the
 * window, every such write is answered by the guest title (compare first, so this cannot loop). */
function attachParentTitleGuard(entry: CarrierEntry) {
  entry.parentTitleObserver?.disconnect()
  if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.head) return
  try {
    const observer = new MutationObserver(() => syncRemoteTitle(entry))
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    entry.parentTitleObserver = observer
  } catch (_error) {
    // swallow-ok: the head guard is an enhancement; the guest observer still updates the title
  }
}
function stopTitleBridge(entry: MaybeCarrier) {
  if (entry === null || entry === undefined) return
  try {
    entry.titleObserver?.disconnect()
    entry.parentTitleObserver?.disconnect()
  } catch (_error) {
    // swallow-ok: observers whose document is gone cannot be disconnected again
  }
  if (entry.titlePollTimer !== null && entry.titlePollTimer !== undefined && typeof clearInterval === 'function') {
    clearInterval(entry.titlePollTimer)
  }
  entry.titleObserver = null
  entry.parentTitleObserver = null
  entry.titlePollTimer = null
  entry.titleNode = null
  if (titleBridgeEntry === entry) titleBridgeEntry = null
}
/** Start (or restart) the bridge for the carrier that now fills the window. */
function startTitleBridge(entry: MaybeCarrier) {
  if (entry === null || entry === undefined || entry.kind !== 'web') return
  if (carrierPool.current !== entry.hostId) return
  if (titleBridgeEntry !== null && titleBridgeEntry !== entry) stopTitleBridge(titleBridgeEntry)
  rememberLocalTitle()
  titleBridgeEntry = entry
  attachTitleObserver(entry)
  attachParentTitleGuard(entry)
  if (entry.titlePollTimer === null || entry.titlePollTimer === undefined) {
    entry.titlePollTimer = setInterval(() => {
      attachTitleObserver(entry)
      syncRemoteTitle(entry)
    }, REMOTE_TITLE_POLL_MS)
    // A warm hidden carrier can outlive the visible page in a test or a background tab: never hold the loop open.
    unrefTimer(entry.titlePollTimer)
  }
  syncRemoteTitle(entry)
}
function onWebFrameLoad(entry: CarrierEntry) {
  if (entry === null || entry.kind !== 'web') return
  const win = webWindow(entry)
  // A fresh iframe's about:blank can dispatch `load` before the assigned URL commits; that is not the remote document.
  try {
    if (win && win.location && win.location.href === 'about:blank') return
  } catch (_error) {
    // swallow-ok: a cross-origin document throws on location reads and is handled below
  }
  if (entry.loadGuard) entry.loadGuard.cancel()
  if (win === null) {
    // The framed page left this origin (an external link, an OAuth hop): that hides the switcher, so bring it back.
    try {
      entry.frame.src = entry.url
    } catch (_error) {
      // swallow-ok: a detached frame reports the refused navigation through the next load event
    }
    return
  }
  // The proxy can answer 200 with an error page: detect it and offer a way out instead of a frame with no switcher.
  let isDsh = false
  try {
    const doc = win.document
    isDsh = Boolean(doc && (doc.querySelector('#root') || doc.querySelector('[data-dsh-root]')))
  } catch (_error) {
    isDsh = false
  }
  if (!isDsh) {
    showCarrierError(entry.errorLayer, entry.notDshMessage || '')
    markCarrierReady(entry)
    return
  }
  hideCarrierError(entry.errorLayer)
  markCarrierReady(entry)
  // The tab follows the remote session from here on (issue #94); the poll covers a document swap the observer misses.
  startTitleBridge(entry)
  const installed = installWebCarrier(entry, win)
  if (!installed) scheduleCarrierInstall(entry)
  if (carrierPool.current === entry.hostId) pushGuestHostRow()
}
/** A row that failed while the sidebar was mounting must not stay missing: retry on a capped backoff until it lands. */
// Stop once the carrier is gone or the row is live.
function stopCarrierInstall(entry: MaybeCarrier) {
  if (entry === null || entry === undefined) return
  if (entry.installTimer !== null && entry.installTimer !== undefined) {
    if (typeof clearTimeout === 'function') clearTimeout(entry.installTimer)
    entry.installTimer = null
  }
}
function scheduleCarrierInstall(entry: MaybeCarrier) {
  if (entry === null || entry === undefined || entry.installTimer) return
  if (!carrierPool.entries.includes(entry)) return
  if ((entry.installAttempts || 0) >= CARRIER_INSTALL_MAX_ATTEMPTS) return
  const delay = CARRIER_INSTALL_RETRY_MS * Math.min(8, 2 ** (entry.installAttempts || 0))
  entry.installAttempts = (entry.installAttempts || 0) + 1
  entry.installTimer = setTimeout(async () => {
    entry.installTimer = null
    if (!carrierPool.entries.includes(entry)) return
    let installed = false
    try {
      if (entry.kind === 'web') {
        const win = webWindow(entry)
        installed = win ? installWebCarrier(entry, win) : false
      } else {
        // A desktop guest retries all three injections: each can fail independently while the sidebar mounts.
        installed = await installHostRow(entry)
        await installGuestTools(entry)
        await installCapabilityBridge(entry)
        await installGuestFocus(entry)
        syncCarrierGuestFocus(entry)
      }
    } catch (_error) {
      installed = false
    }
    if (installed) {
      entry.installAttempts = 0
      if (carrierPool.current === entry.hostId) {
        pushGuestHostRow()
        if (typeof entry.backend.poll === 'function') entry.backend.poll(entry)
      }
      return
    }
    scheduleCarrierInstall(entry)
  }, delay)
  unrefTimer(entry.installTimer)
}

// client/src/carrier-caption.ts - host caption-band measurement and the guest intent-poll script; after carrier-install.ts, before carrier-desktop.ts.
// The remote page keeps its own default topbar layout: nothing here is injected into the guest or rewrites its header/tabs.
/** The page's root element, or null where there is no page. */
function documentRoot(): HTMLElement | null {
  return typeof document === 'undefined' || !document.documentElement ? null : document.documentElement
}
/** The caption band the local host page reserves, or null: without it the carrier starts at the Web fallback offset. */
function desktopCaption(): { height: number } | null {
  const root = documentRoot()
  if (root === null) return null
  if (!root.hasAttribute(CAPTION_MARKER)) return null
  let height = CAPTION_FALLBACK_HEIGHT
  if (typeof getComputedStyle === 'function') {
    try {
      const raw = getComputedStyle(root).getPropertyValue('--dsh-windows-titlebar-height')
      const parsed = Number.parseFloat(String(raw))
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 200) height = parsed
    } catch (_error) {
      // swallow-ok: a titlebar height that cannot be read keeps the measured fallback
    }
  }
  return { height }
}
/** Where a desktop carrier starts: below the local titlebar, or at the top when the host window is fullscreen. */
function desktopCaptionTop(): number {
  const root = documentRoot()
  if (root !== null) {
    try {
      if (root.hasAttribute('data-fullscreen')) return 0
    } catch (_error) {
      // swallow-ok: an uninspectable root keeps the measured band
    }
  }
  const caption = desktopCaption()
  return caption === null ? CAPTION_FALLBACK_HEIGHT : caption.height
}
/** Keep every warm desktop guest aligned below the local band; the host owns its own titlebar and drag region. */
function syncDesktopCarrierTops() {
  const top = desktopCaptionTop() + 'px'
  for (const entry of carrierPool.entries) {
    if (entry.kind === 'desktop') entry.root.style.top = top
  }
}
function watchCaptionState() {
  if (captionStateWatcher !== null || typeof MutationObserver !== 'function') return
  const root = documentRoot()
  if (root === null) return
  captionStateWatcher = new MutationObserver(() => {
    syncDesktopCarrierTops()
  })
  captionStateWatcher.observe(root, {
    attributes: true,
    attributeFilter: ['data-fullscreen'],
  })
}
/** One round trip that takes the guest's intents and clears them: two calls let one queued between them be wiped. */
// A wiped row click never comes back, because the guest already emitted it.
const TAKE_INTENTS_SCRIPT = '(function(){var q=window.__drgBridgeQueue||[];window.__drgBridgeQueue=[];return q})()'

// client/src/carrier-caption.ts - caption band, the sidebar mirror and the scripts injected for them (9b 7/11); after carrier-install.ts, before carrier-desktop.ts.
/** The page's root element, or null where there is no page (a guest document is reached through its own window). */
function documentRoot(): HTMLElement | null {
  return typeof document === 'undefined' || !document.documentElement ? null : document.documentElement
}
/** The caption band this page reserves, or null: without it the remote UI would lay out as the Web build. */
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
/** The menubar inset for a collapsed or expanded band: the guest hands over what DSH's own rule resolves there. */
// The constants are only the fallback for a guest that cannot answer, so a DSH that changes the number still works.
function captionMenuStart(collapsed: unknown, start?: unknown): string {
  const raw = typeof start === 'string' ? start.trim() : ''
  // `getComputedStyle` resolves it to px; a unitless value counts as px too, since the old px-only regex dropped it.
  if (/^\d+(?:\.\d+)?(?:px)?$/.test(raw) && Number.parseFloat(raw) <= CAPTION_MENU_MAX)
    return raw.replace(/px$/, '') + 'px'
  return (collapsed === true ? CAPTION_MENU_START_COLLAPSED : CAPTION_MENU_START) + 'px'
}
/** Publish where the caption menubar starts. Inline, which wins over the shell's stylesheet without touching it, and
 * only while a guest owns the band; `collapsed === null` removes the override again and leaves DSH's own rule in charge. */
function setCaptionMenuStart(collapsed: unknown, start?: unknown): boolean {
  const target = documentRoot()
  if (target === null || !target.style) return false
  if (typeof target.style.setProperty !== 'function') return false
  if (collapsed === null || collapsed === undefined) {
    if (typeof target.style.removeProperty === 'function') target.style.removeProperty(CAPTION_MENU_VAR)
    return true
  }
  target.style.setProperty(CAPTION_MENU_VAR, captionMenuStart(collapsed, start))
  return true
}
/** The band belongs to its owner: the collapsed rail's new-session control sits at 48px, where the menubar starts. */
// `collapsed === null` means "this document has not told us yet", so the state is forgotten, never carried over.
function safeDragGaps(value: unknown): DragGap[] | null {
  if (!Array.isArray(value)) return null
  const gaps: DragGap[] = []
  for (const item of value.slice(0, 24)) {
    if (!item || typeof item !== 'object') continue
    const left = Number((item as { left?: unknown }).left)
    const right = Number((item as { right?: unknown }).right)
    if (!Number.isFinite(left) || !Number.isFinite(right) || left < 0 || right > 8000 || right - left < 8) continue
    gaps.push({ left: Math.round(left), right: Math.round(right) })
  }
  gaps.sort((a, b) => a.left - b.left)
  return gaps
}
/** The native drag strips over the caption band: one per guest-reported gap, never over its controls. */
function layoutGuestGrips(entry: MaybeCarrier) {
  if (
    entry === null ||
    entry === undefined ||
    entry.kind !== 'desktop' ||
    entry.grip === null ||
    entry.grip === undefined
  )
    return
  const captionHeight =
    entry.caption && Number.isFinite(entry.caption.height) ? entry.caption.height : CAPTION_FALLBACK_HEIGHT
  const base = entry.grip
  const gaps = Array.isArray(entry.dragGaps) ? entry.dragGaps : null
  // Guest geometry is in CSS pixels inside the zoomable DSH shell body. layout CSS width is `clientWidth`; a
  // `getBoundingClientRect().width` includes the shell body zoom and would scale the strips a second time.
  // Fall back to the rect only when a test document has no layout clientWidth.
  const viewWidth =
    entry.view && typeof entry.view.clientWidth === 'number' && entry.view.clientWidth > 0
      ? entry.view.clientWidth
      : entry.view && typeof entry.view.getBoundingClientRect === 'function'
        ? entry.view.getBoundingClientRect().width
        : 0
  const guestWidth = typeof entry.viewportWidth === 'number' && entry.viewportWidth > 0 ? entry.viewportWidth : 0
  const scale = viewWidth > 0 && guestWidth > 0 ? viewWidth / guestWidth : 1
  const strips: { left: number; right: number }[] = []
  if (gaps !== null) {
    for (const gap of gaps) strips.push({ left: Math.round(gap.left * scale), right: Math.round(gap.right * scale) })
  } else {
    const knownLeft =
      typeof entry.headerLeft === 'number' && Number.isFinite(entry.headerLeft)
        ? Math.round(entry.headerLeft * scale)
        : null
    const left = CAPTION_GRIP_LEFT
    // Without gap reports the strip still stops before a known conversation header, so its controls stay clickable.
    if (knownLeft === null || knownLeft > left) strips.push({ left, right: knownLeft === null ? 0 : knownLeft })
  }
  if (!entry.grips) entry.grips = [base]
  while (entry.grips.length - 1 < strips.length - 1) {
    const strip = base.cloneNode(false) as HTMLElement
    strip.removeAttribute('data-testid')
    strip.setAttribute('data-drg-grip-extra', '')
    base.parentNode && base.parentNode.insertBefore(strip, base.nextSibling)
    entry.grips.push(strip)
  }
  for (let index = 0; index < entry.grips.length; index += 1) {
    const strip = entry.grips[index]
    const gap = strips[index]
    if (!gap || entry.captionApplied !== true) {
      strip.style.display = 'none'
      continue
    }
    strip.style.display = ''
    strip.style.left = gap.left + 'px'
    strip.style.top = '0px'
    strip.style.height = captionHeight + 'px'
    strip.style.width = gap.right > gap.left ? gap.right - gap.left + 'px' : 'auto'
    strip.style.right = gap.right > gap.left ? 'auto' : '0px'
  }
  // Extra strips beyond the current count stay hidden until a later report needs them.
  for (let rest = strips.length; rest < entry.grips.length; rest += 1) {
    if (entry.grips[rest] !== base) entry.grips[rest].style.display = 'none'
  }
}
function applyGuestSidebar(
  entry: MaybeCarrier,
  collapsed: unknown,
  start?: unknown,
  headerLeft?: unknown,
  dragGaps?: unknown,
  viewportWidth?: unknown,
) {
  if (entry === null || entry === undefined) return
  entry.sidebarCollapsed = collapsed === true ? true : collapsed === false ? false : null
  entry.sidebarStart = typeof start === 'string' ? start : ''
  entry.viewportWidth =
    typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : null
  entry.headerLeft =
    typeof headerLeft === 'number' && Number.isFinite(headerLeft) && headerLeft >= 0 ? Math.round(headerLeft) : null
  entry.dragGaps = safeDragGaps(dragGaps)
  layoutGuestGrips(entry)
  if (carrierPool.current !== entry.hostId || entry.captionApplied !== true) return
  setCaptionMenuStart(entry.sidebarCollapsed === true, entry.sidebarStart)
}
/** True when an intent is the guest's rail report rather than a click on the switcher row. */
function isCaptionSidebarIntent(intent: GuestIntentLike | null | undefined): boolean {
  return intent !== null && typeof intent === 'object' && intent.action === CAPTION_SIDEBAR_INTENT
}
/** Guest half: report the rail state and the inset DSH resolves for it; `executeJavaScript` is the only way back. */
// Both change long after load, so the watcher leaves one intent in the queue the row and file bridge already use.
function mountSidebarMirror(win: Window): unknown {
  try {
    var doc = win.document
    if (!doc || !doc.documentElement) return 'no-document'
    if (win.__drgSidebarMirror === true) return 'already'
    win.__drgSidebarMirror = true
    var read = function () {
      var frame = doc.querySelector('[data-sidebar-collapsed]')
      return frame !== null && frame.getAttribute('data-sidebar-collapsed') !== 'false'
    }
    var readStart = function () {
      try {
        if (typeof win.getComputedStyle !== 'function') return ''
        var computed = win.getComputedStyle(doc.documentElement)
        if (!computed || typeof computed.getPropertyValue !== 'function') return ''
        var value = computed.getPropertyValue('--dsh-windows-menu-start')
        return typeof value === 'string' ? value.trim() : ''
      } catch (_error) {
        return ''
      }
    }
    /** The conversation header owns the left edge of the centered column; the drag strip stops there. */
    var readHeaderLeft = function () {
      try {
        var header = doc.querySelector('header[data-window-drag]')
        if (!header || typeof header.getBoundingClientRect !== 'function') return null
        var rect = header.getBoundingClientRect()
        return rect && typeof rect.left === 'number' && isFinite(rect.left) ? Math.round(rect.left) : null
      } catch (_error) {
        return null
      }
    }
    var readBandHeight = function () {
      try {
        if (typeof win.getComputedStyle === 'function') {
          var raw = win.getComputedStyle(doc.documentElement).getPropertyValue('--dsh-windows-titlebar-height')
          var parsed = parseFloat(String(raw))
          if (isFinite(parsed) && parsed > 0 && parsed <= 200) return parsed
        }
      } catch (_error) {
        // swallow-ok: fall through to DSH's 40px caption
      }
      return 40
    }
    /** Rectangles of the top band where no guest control sits: the host puts native window-drag strips there. */
    var readDragGaps = function () {
      try {
        if (typeof doc.elementFromPoint !== 'function' || typeof win.innerWidth !== 'number' || win.innerWidth <= 0)
          return null
        var leftEdge = 84
        var rightEdge = Math.max(leftEdge, Math.floor(win.innerWidth) - 140)
        var y = Math.max(2, Math.min(readBandHeight() - 2, Math.floor(readBandHeight() / 2)))
        var gaps = []
        var start = null
        var step = 4
        var selector =
          'button,a,input,textarea,select,summary,label,[role="button"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="switch"],[contenteditable="true"],[tabindex]'
        // Reserve the whole topbar control region even while it is hidden (opacity 0 / pointer-events none):
        // the host updates its drag strips on a slower poll, so a strip left over the tabs would swallow the
        // click that first reveals them.
        var reserved: { left: number; right: number }[] = []
        var controls = doc.querySelectorAll('[data-dsh-view-tabs],[class*="_headerUtilities"]')
        for (var c = 0; c < controls.length; c += 1) {
          var control = controls[c]
          if (control === null || control === undefined || typeof control.getBoundingClientRect !== 'function') continue
          var box = control.getBoundingClientRect()
          if (!box || !isFinite(box.left) || !isFinite(box.right)) continue
          if (box.width <= 0 || box.height <= 0) continue
          if (box.bottom <= 0 || box.top >= readBandHeight()) continue
          reserved.push({ left: box.left, right: box.right })
        }
        var inReserved = function (point: number) {
          for (var r = 0; r < reserved.length; r += 1) {
            if (point >= reserved[r].left && point <= reserved[r].right) return true
          }
          return false
        }
        for (var x = leftEdge; x < rightEdge; x += step) {
          var probe = Math.min(rightEdge - 1, x + step / 2)
          var el = doc.elementFromPoint(probe, y)
          var blocked =
            inReserved(probe) ||
            (el !== null && el !== undefined && typeof el.closest === 'function' && el.closest(selector) !== null)
          if (!blocked) {
            if (start === null) start = x
          } else if (start !== null) {
            if (x - start >= 24) gaps.push({ left: start, right: x })
            start = null
          }
        }
        if (start !== null && rightEdge - start >= 24) gaps.push({ left: start, right: rightEdge })
        return gaps
      } catch (_error) {
        return null
      }
    }
    /** Keep the fixed view tabs just left of the fixed header utilities (native caption-band geometry). */
    var syncTopbarLayout = function () {
      try {
        if (!doc.documentElement || typeof win.innerWidth !== 'number' || win.innerWidth <= 0) return
        var right = 156
        // claude-style can zoom the guest body: bounding rects are in zoomed pixels, while a CSS `right` inset is
        // laid out before zoom. Convert back so the 8px gap stays 8px with or without page zoom.
        var zoom = 1
        if (typeof win.getComputedStyle === 'function') {
          var zoomed = parseFloat(win.getComputedStyle(doc.body || doc.documentElement).zoom)
          if (isFinite(zoomed) && zoomed > 0) zoom = zoomed
        }
        var utilities = doc.querySelector('[class*="_headerUtilities"]')
        if (utilities && typeof utilities.getBoundingClientRect === 'function') {
          var box = utilities.getBoundingClientRect()
          if (box && box.width > 1 && box.height > 1 && isFinite(box.left)) {
            // Opening the right sidebar adds its collapse button to the utilities. The native caption band keeps
            // the tabs fixed and lets the utilities keep their left edge: reserve that button's span even while it
            // is not rendered, so toggling the sidebar no longer slides the tabs left.
            var reserveLeft = box.left
            var collapseVisible = false
            if (typeof utilities.querySelectorAll === 'function') {
              var utilityButtons = utilities.querySelectorAll('button')
              for (var b = 0; b < utilityButtons.length; b += 1) {
                var label =
                  (utilityButtons[b].getAttribute('title') || '') +
                  ' ' +
                  (utilityButtons[b].getAttribute('aria-label') || '')
                if (label.indexOf('\u6536\u8d77\u53f3\u4fa7') === -1) continue
                var br = utilityButtons[b].getBoundingClientRect()
                if (br && br.width > 1 && br.height > 1) {
                  collapseVisible = true
                  break
                }
              }
              if (!collapseVisible) {
                var gap = 6
                if (typeof win.getComputedStyle === 'function') {
                  var utilityStyle = win.getComputedStyle(utilities)
                  var parsedGap = parseFloat(utilityStyle.gap || utilityStyle.columnGap)
                  if (isFinite(parsedGap) && parsedGap > 0) gap = parsedGap
                }
                reserveLeft = box.left - (28 + gap) * zoom
              }
            }
            var computed = Math.round((win.innerWidth - reserveLeft + 8) / zoom)
            if (computed > right) right = computed
          }
        }
        doc.documentElement.style.setProperty('--drg-view-tabs-right', right + 'px')
      } catch (_error) {
        // swallow-ok: the CSS default keeps the tabs clear of the host window controls
      }
    }
    var current = function (): GuestSidebarReport {
      syncTopbarLayout()
      var state: GuestSidebarReport = { collapsed: read(), start: readStart() }
      if (typeof win.innerWidth === 'number' && win.innerWidth > 0) state.viewportWidth = Math.round(win.innerWidth)
      var headerLeft = readHeaderLeft()
      if (headerLeft !== null) state.headerLeft = headerLeft
      var gaps = readDragGaps()
      if (gaps !== null) state.dragGaps = gaps
      return state
    }
    var last: GuestSidebarReport | null = null
    var report = function () {
      var state = current()
      if (
        last !== null &&
        state.collapsed === last.collapsed &&
        state.start === last.start &&
        state.viewportWidth === last.viewportWidth &&
        state.headerLeft === last.headerLeft &&
        JSON.stringify(state.dragGaps) === JSON.stringify(last.dragGaps)
      )
        return
      last = state
      var queue = win.__drgBridgeQueue
      if (!queue || typeof queue.push !== 'function') queue = []
      var intent: GuestIntentLike = { action: 'caption-sidebar', collapsed: state.collapsed, start: state.start }
      if (state.viewportWidth !== undefined) intent.viewportWidth = state.viewportWidth
      if (state.headerLeft !== undefined) intent.headerLeft = state.headerLeft
      if (state.dragGaps !== undefined) intent.dragGaps = state.dragGaps
      queue.push(intent)
      win.__drgBridgeQueue = queue
    }
    var reportTimer: number | null = null
    var scheduleReport = function () {
      if (reportTimer !== null && typeof win.clearTimeout === 'function') win.clearTimeout(reportTimer)
      if (typeof win.setTimeout !== 'function') {
        report()
        return
      }
      reportTimer = win.setTimeout(function () {
        reportTimer = null
        report()
      }, 120)
    }
    if (typeof win.MutationObserver === 'function') {
      new win.MutationObserver(scheduleReport).observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['data-sidebar-collapsed'],
        subtree: true,
      })
    }
    if (typeof win.addEventListener === 'function') win.addEventListener('resize', report)
    var headerObserver: MutationObserver | null = null
    var observedHeader: Element | null = null
    var headerResize: ResizeObserver | null = null
    var observeHeader = function (node: Element) {
      if (typeof win.MutationObserver === 'function') {
        try {
          if (headerObserver === null) headerObserver = new win.MutationObserver(scheduleReport)
          else headerObserver.disconnect()
          headerObserver.observe(node, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: [
              'class',
              'style',
              'data-dsh-header-visibility',
              'data-dsh-view-tabs-taken',
              'data-dsh-claude-holds',
            ],
          })
        } catch (_error) {
          // swallow-ok: the 800 ms header poll and resize path still refresh the strip geometry
        }
      }
      if (headerResize !== null) {
        try {
          headerResize.disconnect()
          headerResize.observe(node)
        } catch (_error) {
          // swallow-ok: ResizeObserver may reject a detached header; the next poll rebinds
        }
      }
    }
    var watchHeader = function () {
      var node = doc.querySelector('header[data-window-drag]')
      if (node === null || node === observedHeader) return
      observedHeader = node
      observeHeader(node)
      scheduleReport()
    }
    var ResizeObserverCtor = win.ResizeObserver
    if (typeof ResizeObserverCtor === 'function') {
      try {
        headerResize = new ResizeObserverCtor(scheduleReport)
        headerResize.observe(doc.documentElement)
      } catch (_error) {
        // swallow-ok: the resize listener and header observer still refresh the strip geometry
      }
    }
    watchHeader()
    if (typeof win.setInterval === 'function')
      win.setInterval(function () {
        watchHeader()
        syncTopbarLayout()
      }, 800)
    if (typeof win.setTimeout === 'function') win.setTimeout(report, 300)
    report()
    return current()
  } catch (_error) {
    return 'error'
  }
}
const SIDEBAR_MIRROR_SCRIPT = '(' + mountSidebarMirror.toString() + ')(window)'
/** Guest layout for a Windows caption window: lift the conversation header into the caption row. */
// The sidebar stays below the band, like the native DSH Windows window; only the conversation header is
// compacted into one row and moved up over the frame's titlebar padding. Fullscreen keeps DSH's own layout.
const GUEST_TOPBAR_STYLE_ID = 'drg-guest-topbar'
const GUEST_TOPBAR_CSS = [
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-window-drag]:has([data-conversation-header-leading]){',
  'position:relative!important;z-index:2!important;',
  'box-sizing:border-box!important;',
  // Lift the conversation header into the caption row so shell menu and remote controls share the top row.
  // Tabs keep the plugin's own hover-driven visibility (--dsh-header-controls-opacity); forcing it visible
  // makes the single-row topbar crowded and differs from the native Windows DSH.
  'margin-top:calc(-1 * var(--dsh-windows-titlebar-height))!important;',
  'height:var(--dsh-windows-titlebar-height)!important;',
  'min-height:0!important;',
  'padding:0 148px 0 20px!important;',
  'display:flex!important;align-items:center!important;gap:16px!important;',
  'background:var(--dsw-alias-bg-base)!important;',
  'border-bottom:0.5px solid var(--dsw-alias-border-l3)!important;',
  'overflow:hidden!important;',
  '}',
  // The center column clips its rounded box and starts below the frame titlebar padding: let the lifted
  // header paint and receive clicks above that band without moving the sidebar below it.
  'html[data-windows-titlebar]:not([data-fullscreen]) [class*="_centerCol"]:has(header[data-window-drag]){overflow:visible!important;}',
  // DSH's conversation root starts below the titlebar band and clips its children: the lifted header is
  // 40px above that box, so every clipping wrapper between the center column and the header must open.
  'html[data-windows-titlebar]:not([data-fullscreen]) [class*="_centerCol"] div:has(header[data-window-drag]){overflow:visible!important;}',
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-window-drag]:has([data-conversation-header-leading])>[data-conversation-header-leading]{',
  'flex:none!important;margin:0!important;',
  '}',
  // Both DSH's direct-tabs layout and the claude-style wrapper (titleRow + [data-dsh-view-tabs])
  // are flex children of the header; the wrapper must be flexible while the title row takes the
  // remaining width and the tabs keep their intrinsic width instead of squeezing the title to zero.
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-window-drag]:has([data-conversation-header-leading])>div:not([data-conversation-header-leading]){',
  'flex:1 1 auto!important;min-width:0!important;min-height:0!important;margin:0!important;',
  'padding-inline-start:0!important;display:flex!important;align-items:center!important;gap:10px!important;flex-wrap:nowrap!important;',
  '}',
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-window-drag]:has([data-conversation-header-leading]) [class*="_titleRow"]{',
  'flex:1 1 auto!important;width:auto!important;min-width:0!important;margin:0!important;',
  '}',
  // Anchor the view tabs and header utilities to the viewport's right edge, like claude-style's native caption
  // band. Keeping them inside the shrinking center column made an opened right sidebar push the tabs left.
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-window-drag]:has([data-conversation-header-leading]) [data-dsh-view-tabs]{',
  'position:fixed!important;z-index:3!important;left:auto!important;right:var(--drg-view-tabs-right,264px)!important;',
  'top:calc(var(--dsh-windows-titlebar-height) / 2)!important;transform:translateY(-50%)!important;',
  'flex:0 0 auto!important;width:auto!important;min-width:0!important;margin:0!important;padding:0!important;',
  'min-height:0!important;align-items:center!important;flex-wrap:nowrap!important;justify-content:flex-end!important;gap:8px!important;',
  'pointer-events:none!important;',
  '}',
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-window-drag]:has([data-conversation-header-leading]) [class*="_headerUtilities"]{',
  'position:fixed!important;z-index:3!important;right:148px!important;',
  'top:calc(var(--dsh-windows-titlebar-height) / 2)!important;transform:translateY(-50%)!important;',
  'flex:0 0 auto!important;margin:0!important;padding:0!important;align-items:center!important;',
  '}',
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-window-drag]:has([data-conversation-header-leading]) [class*="_tabs"]{',
  'flex:0 0 auto!important;width:auto!important;min-width:0!important;margin:0!important;padding:0!important;',
  'min-height:0!important;align-items:center!important;flex-wrap:nowrap!important;',
  '}',
  // Keep claude-style's compact 6px tab rhythm; 20px made the right-hand tabs look crowded and pushed them
  // far from the native alignment.
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-window-drag]:has([data-conversation-header-leading]) [data-conversation-tabs]{',
  'flex-wrap:nowrap!important;min-height:0!important;align-items:center!important;gap:6px!important;',
  '}',
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-window-drag]:has([data-conversation-header-leading]) [data-conversation-tabs] button{',
  'white-space:nowrap!important;',
  '}',
  // dsh-claude-style hides the view-tabs wrapper by opacity only; an invisible full-width wrapper must not
  // swallow clicks meant for the title row or small header controls until the header is hovered again.
  'html[data-windows-titlebar]:not([data-fullscreen]) header[data-dsh-header-visibility="hidden"] [data-dsh-view-tabs] *{',
  'pointer-events:none!important;',
  '}',
].join('')
/** One round trip that takes the guest's intents and clears them: two calls let one queued between them be wiped. */
// A wiped rail report never comes back, because the guest already recorded that state as reported.
const TAKE_INTENTS_SCRIPT = '(function(){var q=window.__drgBridgeQueue||[];window.__drgBridgeQueue=[];return q})()'
/** Install the rail watcher in the guest and adopt its report at once; the intent poll only carries later changes. */
async function installSidebarMirror(entry: MaybeCarrier): Promise<boolean> {
  const state = await runGuestScript<GuestSidebarReport | null>(entry, SIDEBAR_MIRROR_SCRIPT, null)
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return false
  if (typeof state.collapsed !== 'boolean') return false
  applyGuestSidebar(
    entry,
    state.collapsed,
    typeof state.start === 'string' ? state.start : '',
    state.headerLeft,
    state.dragGaps,
    state.viewportWidth,
  )
  return true
}
/** Teach the guest the desktop layout: titlebar marker, band height, and fullscreen, which drops the band insets. */
async function applyGuestCaption(entry: MaybeCarrier): Promise<boolean> {
  const caption = entry === null || entry === undefined ? null : entry.caption
  if (caption === null || caption === undefined) return false
  let fullscreen = false
  try {
    fullscreen = document.documentElement.hasAttribute('data-fullscreen')
  } catch (_error) {
    fullscreen = false
  }
  const source =
    '(function(){var doc=document;var root=doc.documentElement;if(!root)return "no-document";' +
    'root.setAttribute("' +
    CAPTION_MARKER +
    '","");' +
    'root.style.setProperty("--dsh-windows-titlebar-height","' +
    caption.height +
    'px");' +
    'root.toggleAttribute("data-fullscreen",' +
    (fullscreen === true ? 'true' : 'false') +
    ');' +
    'var style=doc.getElementById("' +
    GUEST_TOPBAR_STYLE_ID +
    '");if(!style){style=doc.createElement("style");style.id="' +
    GUEST_TOPBAR_STYLE_ID +
    '";(doc.head||root).appendChild(style);}' +
    'style.textContent=' +
    JSON.stringify(GUEST_TOPBAR_CSS) +
    ';' +
    'return "ok"})()'
  return (await runGuestScript(entry, source, '')) === 'ok'
}
function watchCaptionState() {
  if (captionStateWatcher !== null || typeof MutationObserver !== 'function') return
  const root = documentRoot()
  if (root === null) return
  captionStateWatcher = new MutationObserver(() => {
    const entry = shownCarrier()
    if (entry === null || entry.captionApplied !== true) return
    applyGuestCaption(entry)
  })
  captionStateWatcher.observe(root, {
    attributes: true,
    attributeFilter: ['data-fullscreen'],
  })
}
/** Exactly one band, never two: the guest reserves it when the marker landed, else the carrier is pushed below it. */
function syncCarrierCaption(entry: MaybeCarrier, applied: unknown) {
  const caption = entry === null || entry === undefined ? null : entry.caption
  if (caption === null || caption === undefined) return
  entry.captionApplied = applied === true
  entry.root.style.top = entry.captionApplied ? '0px' : caption.height + 'px'
  layoutGuestGrips(entry)
  if (carrierPool.current === entry.hostId) ownCaptionBand(entry, entry.captionApplied === true)
}
function setCaptionLive(live: unknown) {
  const root = documentRoot()
  if (root === null) return
  if (live === true) root.classList.add(CAPTION_LIVE_CLASS)
  else root.classList.remove(CAPTION_LIVE_CLASS)
}
function ownCaptionBand(entry: MaybeCarrier, owned: unknown) {
  const mine = owned === true && entry !== null && entry !== undefined
  setCaptionLive(mine)
  setCaptionMenuStart(mine ? entry.sidebarCollapsed === true : null, mine ? entry.sidebarStart : '')
}

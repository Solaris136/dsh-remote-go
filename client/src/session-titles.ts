// client/src/session-titles.ts - desktop session title backfill: scan unnamed rows, fetch titles, patch only fallback labels (before carrier-desktop.ts).
/** Labels the remote list uses when a session has no projection title yet. */
const SESSION_TITLE_FALLBACKS = ['\u672a\u547d\u540d', 'Untitled', '\u7121\u6a19\u984c', '\u65e0\u6807\u9898']
/** The row title node observed in the remote DSH sidebar; both selectors stay inside a session row. */
const SESSION_TITLE_NODE_SELECTOR =
  '[data-dsh-claude-part~="row-title"], [data-dsh-claude-part="row-title"], .YDXeBa_title'
const SESSION_TITLE_ROW_SELECTOR = '[data-row-key^="session:"]'
/** A recovered title longer than this is not a causal session title: ignore it rather than bloat the guest. */
const SESSION_TITLE_MAX_LENGTH = 300
const SESSION_TITLE_MAX_BATCH = 200
const SESSION_TITLE_POLL_MS = 1200

/** Only ids the Host can safely turn into one cache filename are sent to it. */
function isSessionTitleId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value) && !value.includes('..')
}

function normalizeSessionTitleIds(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : []
  const seen: Record<string, true> = {}
  const ids: string[] = []
  for (const value of list) {
    if (!isSessionTitleId(value) || seen[value]) continue
    seen[value] = true
    ids.push(value)
    if (ids.length >= SESSION_TITLE_MAX_BATCH) break
  }
  return ids
}

/** The guest scan returns a JSON id list; fall back to an empty list on any malformed answer. */
function parseSessionTitleScan(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw === '') return []
  try {
    return normalizeSessionTitleIds(JSON.parse(raw))
  } catch (_error) {
    return []
  }
}

/** Guest half: apply recovered titles to fallback rows only and remember which ids were already requested. */
// Stringified into the remote page, so it may touch only `win`, its parameter, and its own locals.
function mountSessionTitles(
  win: Window,
  incoming?: Record<string, string> | null,
  requestedIds?: string[] | null,
): string | unknown {
  try {
    var doc = win.document
    if (!doc || !doc.documentElement) return 'no-document'
    var state = win.__drgSessionTitles || null
    if (!state) {
      state = { titles: {}, requested: {}, applying: false, observer: null }
      win.__drgSessionTitles = state
    }
    if (incoming && typeof incoming === 'object') {
      for (var id in incoming) {
        if (!Object.prototype.hasOwnProperty.call(incoming, id)) continue
        var raw = incoming[id]
        var title = typeof raw === 'string' ? raw.trim() : ''
        if (title !== '' && title.length <= 300) state.titles[id] = title
      }
    }
    if (requestedIds && typeof requestedIds.length === 'number') {
      for (var i = 0; i < requestedIds.length; i += 1) {
        var requested = requestedIds[i]
        if (typeof requested === 'string' && requested !== '') state.requested[requested] = true
      }
    }
    var isFallback = function (text: string) {
      return (
        text === '\u672a\u547d\u540d' ||
        text === 'Untitled' ||
        text === '\u7121\u6a19\u984c' ||
        text === '\u65e0\u6807\u9898'
      )
    }
    var titleNodeOf = function (row: Element): Element | null {
      try {
        return row.querySelector(
          '[data-dsh-claude-part~="row-title"], [data-dsh-claude-part="row-title"], .YDXeBa_title',
        )
      } catch (_error) {
        return null
      }
    }
    var apply = function () {
      try {
        var rows = doc.querySelectorAll('[data-row-key^="session:"]')
        for (var index = 0; index < rows.length; index += 1) {
          var row = rows[index]
          var key = row.getAttribute('data-row-key') || ''
          if (key.indexOf('session:') !== 0) continue
          var sessionId = key.slice('session:'.length)
          if (sessionId === '') continue
          var node = titleNodeOf(row)
          if (!node) continue
          var current = String(node.textContent || '').trim()
          if (!isFallback(current)) continue
          var recovered = state.titles[sessionId]
          if (typeof recovered !== 'string' || recovered === '') continue
          // React may still own the text node: only write the span's text, never replace the row or its key.
          if (node.textContent !== recovered) node.textContent = recovered
        }
      } catch (_error) {
        // swallow-ok: a navigating document can invalidate queried nodes; the next mutation/scan retries
      }
    }
    var schedule = function () {
      if (state.applying) return
      state.applying = true
      var done = function () {
        state.applying = false
        apply()
      }
      try {
        if (typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(done)
        else done()
      } catch (_error) {
        done()
      }
    }
    if (!state.observer && typeof win.MutationObserver === 'function') {
      try {
        state.observer = new win.MutationObserver(schedule)
        state.observer.observe(doc.documentElement, { childList: true, subtree: true, characterData: true })
      } catch (_error) {
        // swallow-ok: the periodic scan still applies titles when the observer cannot attach
      }
    }
    apply()
    return 'ok'
  } catch (_error) {
    return 'error'
  }
}

/** Scan guest rows that still show a fallback title and were not requested in this document. */
const SESSION_TITLE_SCAN_SCRIPT =
  '(function(){try{' +
  'var state=window.__drgSessionTitles||null;var requested=state&&state.requested?state.requested:{};' +
  'var rows=document.querySelectorAll(\'[data-row-key^="session:"]\');var out=[];var seen={};' +
  'for(var i=0;i<rows.length;i+=1){var row=rows[i];var key=row.getAttribute("data-row-key")||"";' +
  'if(key.indexOf("session:")!==0)continue;var id=key.slice(8);' +
  'if(id===""||requested[id]||seen[id])continue;' +
  'var title=null;try{title=row.querySelector(\'[data-dsh-claude-part~="row-title"], [data-dsh-claude-part="row-title"], .YDXeBa_title\')}catch(_error){}' +
  'if(!title)continue;var text=String(title.textContent||"").trim();' +
  'if(text!=="\\u672a\\u547d\\u540d"&&text!=="Untitled"&&text!=="\\u7121\\u6a19\\u984c"&&text!=="\\u65e0\\u6807\\u9898")continue;' +
  'seen[id]=true;out.push(id);if(out.length>=200)break}' +
  'return JSON.stringify(out)}catch(_error){return "[]"}})()'

function sessionTitlesInstallScript(titles: Record<string, string>, requestedIds: string[]): string {
  return (
    '(' +
    mountSessionTitles.toString() +
    ')(window,' +
    JSON.stringify(titles) +
    ',' +
    JSON.stringify(requestedIds) +
    ')'
  )
}
/** First install for a fresh document: put the observer in place before any ids are requested. */
const SESSION_TITLE_INSTALL_SCRIPT = sessionTitlesInstallScript({}, [])

/** One poll: fetch titles only for rows that still look unnamed and were not requested yet. */
async function pollDesktopSessionTitles(entry: DesktopCarrierEntry): Promise<void> {
  if (entry.titleBackfillBusy === true) return
  entry.titleBackfillBusy = true
  try {
    const raw = await runGuestScript(entry, SESSION_TITLE_SCAN_SCRIPT, '[]')
    const requested = entry.titleBackfillRequested || (entry.titleBackfillRequested = {})
    const ids = parseSessionTitleScan(raw)
      .filter((id) => requested[id] !== true)
      .slice(0, SESSION_TITLE_MAX_BATCH)
    if (ids.length === 0) return
    // Mark before the request: a session with no cached title is never fetched again in this document.
    for (const id of ids) requested[id] = true
    let fetched: Record<string, string> = {}
    try {
      fetched = await api.getSessionTitles(entry.hostId, ids)
    } catch (_error) {
      fetched = {}
    }
    const accepted: Record<string, string> = {}
    for (const id of ids) {
      const value = fetched[id]
      if (typeof value !== 'string') continue
      const title = value.trim()
      if (title === '' || title.length > SESSION_TITLE_MAX_LENGTH) continue
      accepted[id] = title
    }
    entry.titleBackfillTitles = Object.assign({}, entry.titleBackfillTitles || {}, accepted)
    await runGuestScript(entry, sessionTitlesInstallScript(accepted, ids), '')
  } finally {
    entry.titleBackfillBusy = false
  }
}

function stopDesktopSessionTitles(entry: MaybeCarrier): void {
  if (entry === null || entry === undefined) return
  if (
    entry.titleBackfillTimer !== null &&
    entry.titleBackfillTimer !== undefined &&
    typeof clearInterval === 'function'
  ) {
    clearInterval(entry.titleBackfillTimer)
  }
  entry.titleBackfillTimer = null
}

/** Start (or restart) the desktop title backfill for a freshly loaded guest document. */
function startDesktopSessionTitles(entry: DesktopCarrierEntry): void {
  stopDesktopSessionTitles(entry)
  entry.titleBackfillRequested = {}
  entry.titleBackfillTitles = {}
  void runGuestScript(entry, SESSION_TITLE_INSTALL_SCRIPT, '')
  if (typeof setInterval === 'function') {
    entry.titleBackfillTimer = setInterval(() => {
      void pollDesktopSessionTitles(entry)
    }, SESSION_TITLE_POLL_MS)
    unrefTimer(entry.titleBackfillTimer)
  }
  void pollDesktopSessionTitles(entry)
}

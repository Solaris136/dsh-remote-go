// client/src/ui-state.ts - remote UI localStorage persistence for the desktop guest (Web carrier hydrates from the proxy-boot script); after guest-tools.ts, before guest-storage.ts.
/** Only DSH's own preference keys are snapshotted; never cookies, tokens or unrelated origin storage. */
function ownUiStateKey(key: unknown): key is string {
  return typeof key === 'string' && (key.indexOf('dsh.') === 0 || key.indexOf('dsh-') === 0)
}
/** Normalize one API snapshot or guest JSON into a plain key/value map; null means "nothing usable". */
function uiStateEntriesOf(value: unknown): Record<string, string> | null {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch (_error) {
      return null
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const source = parsed as Record<string, unknown>
  const entries: Record<string, string> = {}
  for (const key of Object.keys(source)) {
    if (!ownUiStateKey(key) || typeof source[key] !== 'string') continue
    entries[key] = source[key] as string
  }
  return entries
}
/** Seed the Web carrier's prefixed same-origin store before the iframe loads, as a fallback to the proxy script. */
function seedLocalWebUiState(hostId: string, entries: Record<string, string>): void {
  try {
    if (typeof localStorage === 'undefined') return
    const prefix = 'drg:' + hostId + ':'
    const stale: string[] = []
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (typeof key === 'string' && key.indexOf(prefix) === 0) {
        const own = key.slice(prefix.length)
        if (ownUiStateKey(own) && !Object.prototype.hasOwnProperty.call(entries, own)) stale.push(key)
      }
    }
    for (const key of stale) localStorage.removeItem(key)
    for (const key of Object.keys(entries)) localStorage.setItem(prefix + key, entries[key])
  } catch (_error) {
    // swallow-ok: blocked or full storage falls back to the proxy/guest hydration path
  }
}
/** Guest script (desktop webview): write snapshot keys into the guest's native localStorage and remove stale dsh.* keys. */
function desktopUiStateRestoreScript(entries: Record<string, string> | null): string {
  return (
    '(function(seeded){try{' +
    'var raw=window.localStorage;if(!raw||typeof raw.getItem!=="function"||typeof raw.setItem!=="function")return false;' +
    'var keep={};for(var k in seeded){if(Object.prototype.hasOwnProperty.call(seeded,k))keep[k]=String(seeded[k])}' +
    'function own(key){return typeof key==="string"&&(key.indexOf("dsh.")===0||key.indexOf("dsh-")===0)}' +
    'var current=[];for(var i=0;i<raw.length;i+=1){var key=raw.key(i);if(own(key))current.push(key)}' +
    'var changed=false;for(var j=0;j<current.length;j+=1){var key=current[j];if(!Object.prototype.hasOwnProperty.call(keep,key)){raw.removeItem(key);changed=true}}' +
    'for(var k in keep){if(Object.prototype.hasOwnProperty.call(keep,k)&&raw.getItem(k)!==keep[k]){raw.setItem(k,keep[k]);changed=true}}' +
    'return changed;' +
    '}catch(_error){return false}})(' +
    JSON.stringify(entries || {})
      .replace(/</g, '\\u003c')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029') +
    ')'
  )
}
/** Guest script (desktop webview): install a localStorage view that exposes a fresh snapshot for the parent poll. */
const DESKTOP_UI_STATE_CAPTURE_SCRIPT =
  '(function(){try{' +
  'var raw=window.localStorage;if(!raw||typeof raw.getItem!=="function")return JSON.stringify({installed:false,snapshot:""});' +
  'function own(key){return typeof key==="string"&&(key.indexOf("dsh.")===0||key.indexOf("dsh-")===0)}' +
  'function snapshot(){var out={};var list=[];try{for(var i=0;i<raw.length;i+=1){var key=raw.key(i);if(own(key))list.push(key)}}catch(_error){}for(var j=0;j<list.length;j+=1){var key=list[j];var value=raw.getItem(key);if(typeof value==="string")out[key]=value}return out}' +
  'if(typeof window.__drgUiStateRead==="function")return JSON.stringify({installed:true,snapshot:JSON.stringify(snapshot())});' +
  'var view={get length(){return raw.length},key:function(index){return raw.key(index)},getItem:function(key){return raw.getItem(key)},setItem:function(key,value){raw.setItem(key,String(value))},removeItem:function(key){raw.removeItem(key)},clear:function(){raw.clear()}};' +
  'try{Object.defineProperty(window,"localStorage",{configurable:false,enumerable:true,get:function(){return view}})}catch(_error){}' +
  'window.__drgUiStateRead=function(){return JSON.stringify(snapshot())};' +
  'return JSON.stringify({installed:true,snapshot:JSON.stringify(snapshot())});' +
  '}catch(_error){return JSON.stringify({installed:false,snapshot:""})}})()'
const DESKTOP_UI_STATE_READ_SCRIPT = 'window.__drgUiStateRead ? window.__drgUiStateRead() : ""'

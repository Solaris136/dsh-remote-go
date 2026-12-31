/** Remote DSH UI-state persistence (v2.16): DSH keeps panel widths, workspace sort mode and the current session under
 * `dsh.*` localStorage keys, which are origin/partition scoped. This module validates and stores a small per-host
 * snapshot in the durable Host store and builds the early same-origin script the Web carrier runs before DSH boots,
 * so those preferences survive tunnel port changes, proxy-origin changes and DSH restarts. */
import { API_PREFIX } from './constants.js'
import type { HostEntry, Settings } from './settings.js'

export interface UiStateSnapshot {
  version: 1
  scope: string
  entries: Record<string, string>
  savedAt: string
}

const MAX_ENTRIES = 128
const MAX_KEY_CHARS = 200
const MAX_VALUE_CHARS = 8_000
const MAX_TOTAL_CHARS = 300_000
const KEY_PATTERN = /^dsh[.-][^\u0000-\u001f]{0,198}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Keep only bounded string preferences under DSH's own key space; never tokens, cookies or unrelated origin data. */
export function sanitizeUiStateEntries(raw: unknown): Record<string, string> | null {
  if (!isRecord(raw)) return null
  const out: Record<string, string> = {}
  let total = 0
  let count = 0
  for (const key of Object.keys(raw)) {
    const value = raw[key]
    if (typeof value !== 'string') continue
    if (!KEY_PATTERN.test(key) || key.length > MAX_KEY_CHARS || value.length > MAX_VALUE_CHARS) continue
    count += 1
    if (count > MAX_ENTRIES) throw new Error('too many ui-state entries')
    total += key.length + value.length
    if (total > MAX_TOTAL_CHARS) throw new Error('ui-state snapshot is too large')
    out[key] = value
  }
  return out
}

/** Read one persisted snapshot, dropping malformed entries instead of failing the whole store load. */
export function readStoredUiState(raw: unknown): UiStateSnapshot | null {
  if (!isRecord(raw) || raw.version !== 1) return null
  if (typeof raw.scope !== 'string' || raw.scope === '' || typeof raw.savedAt !== 'string') return null
  let entries: Record<string, string> | null
  try {
    entries = sanitizeUiStateEntries(raw.entries)
  } catch {
    return null
  }
  if (entries === null) return null
  return { version: 1, scope: raw.scope, entries, savedAt: raw.savedAt }
}

/** Which remote UI a host entry currently points at: changing address, profile or attach target starts fresh state. */
export function uiStateScope(entry: HostEntry, settings: Settings): string {
  const remote = `${entry.address}:${entry.port}:${entry.username ?? ''}`
  if (entry.attach?.mode === 'url') return `${remote}|attach:url:${entry.attach.url ?? ''}`
  if (entry.attach?.mode === 'log') return `${remote}|attach:log:${entry.attach.logPath ?? ''}`
  return `${remote}|launch:${settings.bootstrap?.profile ?? 'web'}`
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** The same-origin script for the Web carrier: hydrate prefixed localStorage before DSH boots, then persist writes. */
export function webUiStateScript(hostId: string, snapshot: UiStateSnapshot | null): string {
  const id = scriptJson(hostId)
  const entries = scriptJson(snapshot ? snapshot.entries : null)
  return `(function(){try{
var hostId=${id}, seeded=${entries}, prefix='drg:'+hostId+':', raw=null;
try{raw=window.localStorage}catch(_e){return}
if(!raw||typeof raw.getItem!=='function'||typeof raw.setItem!=='function')return;
var marker=window.__drgStoragePartition;
if(marker===hostId&&window.__drgUiStateReady===true)return;
if(seeded){for(var k in seeded){if(Object.prototype.hasOwnProperty.call(seeded,k)){try{raw.setItem(prefix+k,String(seeded[k]))}catch(_e){}}}}
function keys(){var out=[];try{for(var i=0;i<raw.length;i+=1){var key=raw.key(i);if(typeof key==='string'&&key.indexOf(prefix)===0){var own=key.slice(prefix.length);if(own.indexOf('dsh.')===0||own.indexOf('dsh-')===0)out.push(own)}}}catch(_e){}return out}
function snapshot(){var out={};var list=keys();for(var i=0;i<list.length;i+=1){var own=list[i];var val=raw.getItem(prefix+own);if(typeof val==='string')out[own]=val}return out}
var timer=null,dirty=false,sending=false;
function endpoint(){return '/dsh-remote-go/api/hosts/'+encodeURIComponent(hostId)+'/ui-state'}
function send(){if(sending)return;if(timer!==null&&typeof clearTimeout==='function'){clearTimeout(timer);timer=null}if(!dirty)return;dirty=false;sending=true;var body=JSON.stringify({entries:snapshot()});try{var f=fetch(endpoint(),{method:'PUT',headers:{'content-type':'application/json','x-dsh-remote-go':'1'},credentials:'same-origin',keepalive:true,body:body});if(f&&typeof f.then==='function'){f.then(function(){sending=false;if(dirty)send()},function(){sending=false})}else{sending=false}}catch(_e){sending=false}}
function schedule(){dirty=true;if(sending)return;if(timer===null&&typeof setTimeout==='function'){timer=setTimeout(function(){timer=null;send()},120);if(timer&&typeof timer.unref==='function')timer.unref()}}
function prefixed(key){return prefix+String(key)}
var view={get length(){return keys().length},key:function(index){var list=keys();var at=Number(index);return at>=0&&at<list.length&&Math.floor(at)===at?list[at]:null},getItem:function(key){return raw.getItem(prefixed(key))},setItem:function(key,value){raw.setItem(prefixed(key),String(value));schedule()},removeItem:function(key){raw.removeItem(prefixed(key));schedule()},clear:function(){var list=keys();for(var i=0;i<list.length;i+=1)raw.removeItem(prefixed(list[i]));schedule()}};
try{Object.defineProperty(window,'localStorage',{configurable:false,enumerable:true,get:function(){return view}})}catch(_e){return}
window.__drgStoragePartition=hostId;window.__drgUiStateReady=true;
if(typeof window.addEventListener==='function'){try{window.addEventListener('storage',function(event){var key=event&&typeof event.key==='string'?event.key:null;if(key===null||key.indexOf(prefix)===0)return;if(typeof event.stopImmediatePropagation==='function')event.stopImmediatePropagation()},true)}catch(_e){}}
if(typeof window.addEventListener==='function'){window.addEventListener('pagehide',send);window.addEventListener('beforeunload',send)}
}catch(_e){}})();`
}

/** Same-origin script tag injected into the Web carrier's HTML before the app bundle (CSP-'self' safe). */
export function webUiStateScriptTag(hostId: string, snapshot: UiStateSnapshot | null): string {
  const rev = snapshot ? encodeURIComponent(snapshot.savedAt) : '0'
  return `<script src="${API_PREFIX}/hosts/${encodeURIComponent(hostId)}/ui-state.js?rev=${rev}"></script>`
}

/** Put the script tag at the earliest executable point of an HTML document. */
export function injectUiStateScript(html: string, tag: string): string {
  const text = String(html)
  const head = /<head(?:\s[^>]*)?>/i.exec(text)
  if (head) {
    const at = head.index + head[0].length
    return text.slice(0, at) + tag + text.slice(at)
  }
  const script = /<script\b/i.exec(text)
  if (script) return text.slice(0, script.index) + tag + text.slice(script.index)
  const body = /<body(?:\s[^>]*)?>/i.exec(text)
  if (body) return text.slice(0, body.index) + tag + text.slice(body.index)
  return tag + text
}

/** The Web script endpoint response: no-store JS; unknown hosts still get an inert script after the route's auth. */
export function uiStateScriptResponse(hostId: string, snapshot: UiStateSnapshot | null) {
  return { status: 200, body: webUiStateScript(hostId, snapshot) }
}

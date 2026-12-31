/** Durable local state: hosts and settings, sanitized here. Durability belongs to a `StateMedium` — the DSH storage
 * domain in production, an in-memory document in tests — so this module never touches a file. */
import path from 'node:path'
import type { Logger } from './util.js'
import { deepMerge, isPlainObject, nowIso, randomId } from './util.js'
import { defaultSettings, sanitizeHostEntry, sanitizeSettings } from './settings.js'
import type { HostEntry, Settings } from './settings.js'
import { readStoredUiState, type UiStateSnapshot } from './ui-state.js'

/** The in-memory snapshot `load()` returns and every accessor reads. */
export interface StoreData {
  hosts: HostEntry[]
  settings: Settings
  /** Remote UI localStorage snapshots, keyed by host id (v2.16). */
  uiState: Record<string, UiStateSnapshot>
}

/** One persisted document. Values are unknown on purpose: the medium stores data, `settings.ts` owns the shape. */
export interface StateDocument {
  hosts: unknown[]
  settings: unknown
  uiState?: unknown
}

/** Where a document lives. A medium reports `corrupt` when a stored document existed but could not be read. */
export interface StateMedium {
  read(): Promise<{ document: StateDocument | null; corrupt?: boolean }>
  write(document: StateDocument): Promise<void>
  /** Release the medium (a storage-domain handle) when the plugin unloads. */
  dispose?(): void
}

export interface HostStoreOptions {
  medium: StateMedium
  logger?: Logger
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export class HostStore {
  declare medium: StateMedium
  declare logger: Logger
  data: StoreData = { hosts: [], settings: defaultSettings(), uiState: {} }
  /** Whether the medium reported an unreadable stored document; the host list falls back to empty. */
  corrupt = false
  loaded = false

  constructor(options: HostStoreOptions) {
    this.medium = options.medium
    this.logger = options.logger ?? console
  }

  /** Whether the stored host list had to be quarantined, i.e. the host list is the empty fallback. */
  get hostsCorrupt(): boolean {
    return this.corrupt
  }

  async load(): Promise<StoreData> {
    if (this.loaded) return this.data
    try {
      const stored = await this.medium.read()
      this.corrupt = stored.corrupt === true
      const hosts = asArray(stored.document?.hosts)
      this.data.hosts = hosts.filter((item): item is HostEntry => item !== null && typeof item === 'object')
      this.data.settings = sanitizeSettings(stored.document?.settings)
      const uiState: Record<string, UiStateSnapshot> = {}
      const storedUiState = isPlainObject(stored.document?.uiState) ? stored.document.uiState : {}
      for (const key of Object.keys(storedUiState)) {
        const snapshot = readStoredUiState(storedUiState[key])
        if (snapshot !== null) uiState[key] = snapshot
      }
      this.data.uiState = uiState
    } catch (error) {
      // A storage failure must not take the whole plugin down: serve the defaults and keep the medium for a later write.
      this.corrupt = true
      this.logger.warn?.('[dsh-remote-go] could not read the stored state:', error)
    }
    this.loaded = true
    return this.data
  }

  async #persist(): Promise<void> {
    await this.medium.write({ hosts: this.data.hosts, settings: this.data.settings, uiState: this.data.uiState })
    this.corrupt = false
  }

  listHosts(): HostEntry[] {
    return this.data.hosts.map((host) => ({ ...host }))
  }

  getHost(id: string): HostEntry | null {
    const host = this.data.hosts.find((item) => item.id === id)
    return host ? { ...host } : null
  }

  async upsertHost(rawEntry: unknown, options: { settings?: Settings } = {}): Promise<HostEntry | null> {
    await this.load()
    // A caller may name an id only if this store already issued it: the id keys the credential records, the proxy's
    // per-host routes and the client's host links, so a client-chosen id (malformed, too long, duplicate) is not adopted.
    const rawId = isPlainObject(rawEntry) && typeof rawEntry.id === 'string' ? rawEntry.id : ''
    const existing = rawId === '' ? null : this.getHost(rawId)
    const entry = sanitizeHostEntry(rawEntry, { settings: options.settings ?? this.data.settings, existing })
    entry.id = existing ? existing.id : randomId('h')
    const index = this.data.hosts.findIndex((item) => item.id === entry.id)
    if (index >= 0) this.data.hosts[index] = { ...this.data.hosts[index], ...entry }
    else this.data.hosts.push(entry)
    await this.#persist()
    return this.getHost(entry.id)
  }

  async removeHost(id: string): Promise<boolean> {
    await this.load()
    const before = this.data.hosts.length
    this.data.hosts = this.data.hosts.filter((item) => item.id !== id)
    const removed = before !== this.data.hosts.length
    const hadUiState = Object.hasOwn(this.data.uiState, id)
    if (hadUiState) delete this.data.uiState[id]
    if (removed || hadUiState) await this.#persist()
    return removed
  }

  async patchHost(id: string, patch: Record<string, unknown>): Promise<HostEntry | null> {
    await this.load()
    const host = this.data.hosts.find((item) => item.id === id)
    if (!host) return null
    Object.assign(host, patch, { updatedAt: nowIso() })
    await this.#persist()
    return { ...host }
  }

  getSettings(): Settings {
    return this.data.settings
  }

  /** One host's saved remote UI snapshot, or null when it has none. */
  getUiState(id: string): UiStateSnapshot | null {
    const snapshot = this.data.uiState[id]
    return snapshot ? { ...snapshot, entries: { ...snapshot.entries } } : null
  }

  /** Replace one host's UI snapshot; a removed host cannot be written back. */
  async saveUiState(id: string, entries: Record<string, string>, scope: string): Promise<UiStateSnapshot | null> {
    await this.load()
    if (!this.data.hosts.some((item) => item.id === id)) return null
    const snapshot: UiStateSnapshot = { version: 1, scope, entries: { ...entries }, savedAt: nowIso() }
    this.data.uiState[id] = snapshot
    await this.#persist()
    return { ...snapshot, entries: { ...snapshot.entries } }
  }

  async saveSettings(raw: unknown): Promise<Settings> {
    await this.load()
    const patch = isPlainObject(raw) ? raw : {}
    // Merge the patch onto the *current* settings. Spreading it over the defaults reset every field the patch did not
    // name — a patch of `autoReconnect.maxAttempts` also rewound `baseDelayMs` from a configured 5000 back to 800.
    this.data.settings = sanitizeSettings(deepMerge(this.data.settings, patch))
    await this.#persist()
    return this.data.settings
  }
}

/** An in-memory medium: the test double and the last-resort fallback when a composition has no storage domain. */
export function createMemoryMedium(initial: StateDocument | null = null): StateMedium {
  let document = initial === null ? null : structuredClone(initial)
  return {
    async read() {
      return { document: document === null ? null : structuredClone(document) }
    },
    async write(next) {
      document = structuredClone(next)
    },
  }
}

export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : null
  if (home) return home
  const userHome = env.USERPROFILE || env.HOME || process.cwd()
  return path.join(userHome, '.dsh')
}

export function resolveStateDir(home: string): string {
  return path.join(home, 'remote-go')
}

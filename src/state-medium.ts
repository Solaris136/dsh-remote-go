/** The production state medium: one document in DSH's storage domain (`ctx.storageDomain`), plus a one-time import of
 * the files earlier versions kept under `$DSH_HOME/remote-go`. The plugin stays dependency-free, so the domain schema is
 * a pass-through at the storage boundary and `settings.ts` keeps owning validation. */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createMemoryMedium, type StateDocument, type StateMedium } from './store.js'
import type { Logger } from './util.js'

/** The DSH storage-domain service, narrowed to the one call this plugin makes. */
interface DomainHandle {
  global: { get(): unknown; set(value: unknown): Promise<void> }
  close(): Promise<void>
}
interface StorageDomainService {
  open(spec: unknown): Promise<DomainHandle>
}
/** DSH types record schemas as zod and calls only `parse`/`safeParse`; this plugin validates its own records. */
const PASSTHROUGH = {
  parse: (value: unknown): unknown => value,
  safeParse: (value: unknown) => ({ success: true as const, data: value }),
}
const DOMAIN_SPEC = {
  // Storage unit/table names use `[a-z][a-z0-9_]*` (UNIT_NAME_RE); a hyphen would reject the whole medium.
  name: 'dsh_remote_go',
  version: 1,
  tables: {},
  global: {
    schema: PASSTHROUGH,
    initial: { hosts: [] as unknown[], settings: null as unknown, uiState: {} as Record<string, unknown> },
  },
}

/** A plugin reload can overlap the previous activation's asynchronous domain close, so `already-open` is transient:
 * wait for that close within a bounded window instead of latching the medium as failed. */
const OPEN_ATTEMPTS = 20
const OPEN_RETRY_DELAY_MS = 100

function isAlreadyOpen(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'already-open'
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

interface LegacyReadResult {
  status: 'ok' | 'absent' | 'corrupt'
  value: unknown
}

/** Read one legacy JSON file. Only bad JSON is `corrupt`; a permission or IO error is `absent` for this migration. */
async function readLegacyJson(file: string): Promise<LegacyReadResult> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch {
    // Missing or unreadable: nothing to import. A bad document is the `corrupt` case below.
    return { status: 'absent', value: null }
  }
  try {
    return { status: 'ok', value: JSON.parse(text) }
  } catch {
    return { status: 'corrupt', value: null }
  }
}

/** The document an earlier file-backed version left behind, or null when there is nothing to import. */
async function readLegacyDocument(stateDir: string): Promise<{ document: StateDocument; corrupt: boolean } | null> {
  const hosts = await readLegacyJson(path.join(stateDir, 'hosts.json'))
  const settings = await readLegacyJson(path.join(stateDir, 'settings.json'))
  if (hosts.status === 'absent' && settings.status === 'absent') return null
  return {
    document: {
      hosts: Array.isArray(hosts.value) ? hosts.value : [],
      // An absent settings file becomes `{}` (defaults) rather than `null`, so a corrupt hosts file cannot look
      // "initial" forever and be re-imported on every start.
      settings: settings.status === 'ok' ? settings.value : {},
    },
    corrupt: hosts.status === 'corrupt' || settings.status === 'corrupt',
  }
}

function asDocument(value: unknown): StateDocument {
  const record = value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    hosts: Array.isArray(record.hosts) ? record.hosts : [],
    settings: record.settings ?? null,
    uiState: record.uiState !== null && typeof record.uiState === 'object' ? record.uiState : {},
  }
}

/** Whether the domain still holds its initial value, i.e. this plugin never wrote a document. */
function isInitial(value: unknown): boolean {
  const document = asDocument(value)
  return document.hosts.length === 0 && document.settings === null && Object.keys(document.uiState ?? {}).length === 0
}

export interface StateMediumOptions {
  /** `ctx.get` — the service probe every kernel adapter in this plugin uses. */
  get: (name: string) => unknown
  stateDir: string
  logger?: Logger
}

/** Build the medium for one activation. A composition without the storage domain keeps the plugin working in memory. */
export function createStateMedium(options: StateMediumOptions): StateMedium {
  const logger = options.logger ?? console
  let service: StorageDomainService | null = null
  try {
    const candidate = options.get('storageDomain')
    if (
      candidate !== null &&
      typeof candidate === 'object' &&
      typeof (candidate as StorageDomainService).open === 'function'
    ) {
      service = candidate as StorageDomainService
    }
  } catch {
    // swallow-ok: an unreadable service is the same as an absent one; the memory medium keeps the UI usable
  }
  if (service === null) {
    logger.warn?.('[dsh-remote-go] no storage domain in this composition; host state will not survive a restart')
    return createMemoryMedium()
  }
  const storage = service
  let domain: DomainHandle | null = null
  let opening: Promise<DomainHandle | null> | null = null

  async function openWithRetry(): Promise<DomainHandle | null> {
    for (let attempt = 1; attempt <= OPEN_ATTEMPTS; attempt += 1) {
      try {
        const handle = await storage.open(DOMAIN_SPEC)
        domain = handle
        return handle
      } catch (error) {
        if (!isAlreadyOpen(error) || attempt === OPEN_ATTEMPTS) {
          logger.error?.('[dsh-remote-go] could not open the storage domain:', error)
          return null
        }
        // The previous activation's cleanup is asynchronous; yield to the event loop and let it close the domain
        // before trying again. A failed open is never latched: the next read/write starts a fresh open.
        await delay(OPEN_RETRY_DELAY_MS)
      }
    }
    return null
  }

  function open(): Promise<DomainHandle | null> {
    if (domain !== null) return Promise.resolve(domain)
    if (opening !== null) return opening
    opening = openWithRetry().finally(() => {
      opening = null
    })
    return opening
  }

  return {
    async read() {
      const handle = await open()
      if (handle === null) return { document: null }
      const value = handle.global.get()
      if (!isInitial(value)) return { document: asDocument(value) }
      // First run on this storage domain: adopt the old files exactly once, then write them back as the domain document.
      const legacy = await readLegacyDocument(options.stateDir)
      if (legacy === null) return { document: null }
      await handle.global.set(legacy.document)
      logger.info?.('[dsh-remote-go] imported the previous file-backed state into the storage domain')
      return legacy
    },
    async write(document) {
      const handle = await open()
      if (handle === null) throw new Error('the DSH storage domain is unavailable')
      await handle.global.set(document)
    },
    dispose() {
      const handle = domain
      domain = null
      void handle?.close().catch(() => {})
    },
  }
}

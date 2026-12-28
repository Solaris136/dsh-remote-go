/** Per-host secrets in DSH's own credential store (`ctx.credentials`): SSH passwords and launch tokens, never in
 * `hosts.json`; with no credential service nothing is persisted. The record API and the `<scope>/<id>` grammar live in
 * `kernel-adapter.ts`. A moved grammar (`changed`) does not change the keys this plugin generates — the stored form is
 * the one already on users' machines — but it is reported once, because a later refused save must not look like a
 * silent no-op. */
import { credentialRecordKey, createKernelAdapter } from './kernel-adapter.js'
import type { CredentialRecordApi } from './kernel-adapter.js'
import { HOST_ID_RE } from './settings.js'
import { isPlainObject } from './util.js'
import type { Logger } from './util.js'

/** The DSH context surface the store resolves its service through (only `get` is read). */
export interface CredentialContext {
  get(name: string): unknown
}

export interface SecretStoreOptions {
  logger?: Logger
  ctx?: CredentialContext
}

/** The secret store the connect pipeline talks to. Every method answers "not stored"/"not saved" instead of throwing. */
export interface SecretStore {
  available(): boolean
  get(hostId: string): Promise<string | null>
  has(hostId: string): Promise<boolean>
  set(hostId: string, password: string): Promise<boolean>
  remove(hostId: string): Promise<boolean>
  getToken(hostId: string): Promise<string | null>
  setToken(hostId: string, token: string): Promise<boolean>
  removeToken(hostId: string): Promise<boolean>
  /** The explicit token supplied for attaching to an existing remote web (never in hosts.json). */
  getAttachToken(hostId: string): Promise<string | null>
  setAttachToken(hostId: string, token: string): Promise<boolean>
  removeAttachToken(hostId: string): Promise<boolean>
}

const RECORD_SCOPE = 'dsh-remote-go'
const PAYLOAD_VERSION = 1
/** One record family: the key prefix, the payload field, and the word used in warnings. */
interface SecretKind {
  prefix: string
  field: 'password' | 'token'
  label: string
}
const PASSWORD: SecretKind = { prefix: 'ssh-password-', field: 'password', label: 'password' }
const TOKEN: SecretKind = { prefix: 'launch-token-', field: 'token', label: 'launch token' }
const ATTACH_TOKEN: SecretKind = { prefix: 'attach-token-', field: 'token', label: 'attach token' }

/** DSH addresses a record as `<scope>/<id>` and both segments must match `/^[a-z][a-z0-9-]*$/` (`parseCredentialKey` in
 * `@deepseek-ai/dsh-credentials`): a colon-separated key would be stored as given and rejected on the next read,
 * failing every other credential with it. A host id is `h_<base36>`, whose only out-of-grammar character is the
 * underscore; it maps onto `-` without collisions (the suffix never contains one), so only our ids are addressable. */
function recordKey(hostId: unknown, kind: SecretKind): string | null {
  if (typeof hostId !== 'string' || !HOST_ID_RE.test(hostId)) return null
  return credentialRecordKey(RECORD_SCOPE, kind.prefix + hostId.replace(/_/g, '-'))
}

export function passwordRecordKey(hostId: unknown): string | null {
  return recordKey(hostId, PASSWORD)
}

export function tokenRecordKey(hostId: unknown): string | null {
  return recordKey(hostId, TOKEN)
}

/** Build the store for one plugin activation. */
export function createSecretStore(options: SecretStoreOptions = {}): SecretStore {
  const logger = options.logger ?? console
  const kernel = createKernelAdapter(options.ctx)
  let grammarChecked = false
  let serviceChangedNoted = false

  function noteGrammar(): void {
    if (grammarChecked) return
    grammarChecked = true
    const probe = kernel.credentialKeyGrammar()
    if (probe.state !== 'changed') return
    logger.warn?.(
      '[dsh-remote-go] the kernel credential key grammar changed; keys keep their stored form and saves may stop working:',
      probe.detail,
    )
  }

  /** The record API, or `null` when this composition has no credential service. */
  function credentials(): CredentialRecordApi | null {
    const probe = kernel.credentialService()
    if (probe.state === 'ok' && probe.value !== null) {
      noteGrammar()
      return probe.value
    }
    // A present service whose members changed shape is not "no credential service": answering null
    // silently would present every remembered secret as forgotten. Report it once per store.
    if (probe.state === 'changed') {
      if (!serviceChangedNoted) {
        serviceChangedNoted = true
        logger.warn?.(
          '[dsh-remote-go] the kernel credential service changed shape; saved secrets cannot be read or written:',
          probe.detail,
        )
      }
      return null
    }
    if (probe.reason === 'lookup-failed') {
      logger.warn?.('[dsh-remote-go] credential service lookup failed:', probe.detail)
    }
    return null
  }

  async function read(kind: SecretKind, hostId: string): Promise<string | null> {
    const service = credentials()
    const key = recordKey(hostId, kind)
    if (!service || key === null) return null
    try {
      const record = await service.readRecord(key)
      const payload = record && record.kind === 'grant' ? record.payload : null
      // A stored payload is untrusted JSON from the credential document: narrow it, never cast it.
      if (!isPlainObject(payload)) return null
      const value = payload[kind.field]
      if (payload.version !== PAYLOAD_VERSION || typeof value !== 'string' || value === '') return null
      return value
    } catch (error) {
      logger.warn?.(`[dsh-remote-go] could not read the saved ${kind.label}:`, error)
      return null
    }
  }

  async function write(kind: SecretKind, hostId: string, value: unknown): Promise<boolean> {
    const service = credentials()
    const key = recordKey(hostId, kind)
    if (!service || key === null || typeof value !== 'string' || value === '') return false
    try {
      await service.modifyRecord(key, async () => ({
        kind: 'grant',
        payload: { version: PAYLOAD_VERSION, [kind.field]: value },
      }))
      return true
    } catch (error) {
      logger.warn?.(`[dsh-remote-go] could not save the ${kind.label}:`, error)
      return false
    }
  }

  async function remove(kind: SecretKind, hostId: string): Promise<boolean> {
    const service = credentials()
    const key = recordKey(hostId, kind)
    if (!service || key === null || typeof service.deleteRecord !== 'function') return false
    try {
      await service.deleteRecord(key)
      return true
    } catch (error) {
      logger.warn?.(`[dsh-remote-go] could not delete the saved ${kind.label}:`, error)
      return false
    }
  }

  return {
    available() {
      return credentials() !== null
    },
    get(hostId) {
      return read(PASSWORD, hostId)
    },
    async has(hostId) {
      return (await read(PASSWORD, hostId)) !== null
    },
    set(hostId, password) {
      return write(PASSWORD, hostId, password)
    },
    remove(hostId) {
      return remove(PASSWORD, hostId)
    },
    getToken(hostId) {
      return read(TOKEN, hostId)
    },
    setToken(hostId, token) {
      return write(TOKEN, hostId, token)
    },
    removeToken(hostId) {
      return remove(TOKEN, hostId)
    },
    getAttachToken(hostId) {
      return read(ATTACH_TOKEN, hostId)
    },
    setAttachToken(hostId, token) {
      return write(ATTACH_TOKEN, hostId, token)
    },
    removeAttachToken(hostId) {
      return remove(ATTACH_TOKEN, hostId)
    },
  }
}

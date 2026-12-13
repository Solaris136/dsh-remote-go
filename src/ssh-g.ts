/** Effective SSH destination values from the local OpenSSH client (`ssh -G`): the one authority for `Include`, `Match`,
 * `ProxyJump` and token expansion that a hand-written parser would have to re-implement. Read-only: `-G` prints the
 * configuration and exits without dialing. */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)
/** The settings this plugin consumes; everything else in `ssh -G` is irrelevant here. */
export interface SshGEffective {
  host: string | null
  user: string | null
  port: number | null
  identityFiles: string[]
  proxyJump: string | null
}
/** How one effective read is obtained; injectable so a test never has to depend on the local `ssh`. */
export type SshGRunner = (destination: string, configPath: string) => Promise<string | null>
/** A destination that cannot be confused with an option. */
const SAFE_DESTINATION = /^[A-Za-z0-9._@%:/\[\]-]+$/
/** Run `ssh -G` for one config file. Any failure (no client, unreadable file, timeout) is `null`, never a throw. */
export async function runSshG(destination: string, configPath: string): Promise<string | null> {
  if (!SAFE_DESTINATION.test(destination) || destination.startsWith('-') || !existsSync(configPath)) return null
  try {
    const { stdout } = await execFileAsync('ssh', ['-G', '-F', configPath, destination], {
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 1 << 20,
    })
    return typeof stdout === 'string' ? stdout : null
  } catch {
    // swallow-ok: an absent client or a rejected config falls back to the pure parser
    return null
  }
}
/** Parse the `keyword value` lines the client prints; repeated `identityfile` lines accumulate. */
export function parseSshG(text: unknown): SshGEffective | null {
  if (typeof text !== 'string' || text === '') return null
  const out: SshGEffective = { host: null, user: null, port: null, identityFiles: [], proxyJump: null }
  let found = false
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-z]+)\s+(.*)$/.exec(line.trim())
    if (!match) continue
    found = true
    const [, key, value] = match
    if (key === 'hostname' && value !== '') out.host = value
    else if (key === 'user' && value !== '') out.user = value
    else if (key === 'port' && /^\d+$/.test(value)) out.port = Number(value)
    else if (key === 'identityfile' && value !== '') out.identityFiles.push(value)
    else if (key === 'proxyjump' && value !== 'none' && value !== '') out.proxyJump = value
  }
  return found ? out : null
}

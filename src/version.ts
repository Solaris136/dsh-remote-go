/** Version parsing/comparison and the exact-version parity rule, covering the shapes DSH and Node publish (`0.2.2-rc.1`, `24.22.2`, optional `v`). */

/** A parsed version: numeric core, semver identifiers for the pre-release, the raw input. */
export interface ParsedVersion {
  raw: string
  major: number
  minor: number
  patch: number
  prerelease: (string | number)[]
  build: string | null
}
/** The parity verdict the Client renders next to a host. */
export interface VersionParity {
  status: 'unknown' | 'same' | 'different'
  local: string | null
  remote: string | null
  same: boolean
  // Structurally `BilingualText` (util.ts); spelled inline so this module stays dependency-free.
  message: { zh: string; en: string }
}

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/

export function parseVersion(input: unknown): ParsedVersion | null {
  const text = typeof input === 'string' ? input.trim() : ''
  const match = text === '' ? null : VERSION_RE.exec(text)
  if (!match) return null
  const [, major, minor, patch, prerelease, build] = match
  return {
    raw: text,
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease ? prerelease.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [],
    build: build ?? null,
  }
}

export function normalizeVersion(input: unknown): string {
  const parsed = parseVersion(input)
  if (!parsed) return String(input ?? '').trim()
  const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`
  return parsed.prerelease.length > 0 ? `${core}-${parsed.prerelease.join('.')}` : core
}

// Semver identifier comparison: numeric identifiers sort first. The two `as number` assertions only
// restore the branch `typeof` already proved — nothing is coerced.
function compareIdentifiers(a: string | number, b: string | number): number {
  const aNum = typeof a === 'number'
  const bNum = typeof b === 'number'
  if (aNum && bNum) return a === b ? 0 : (a as number) < (b as number) ? -1 : 1
  if (aNum) return -1 // numeric identifiers sort before alphanumeric ones
  if (bNum) return 1
  return a === b ? 0 : String(a) < String(b) ? -1 : 1
}

export function compareVersions(a: unknown, b: unknown): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) {
    const sa = String(a ?? '')
    const sb = String(b ?? '')
    return sa === sb ? 0 : sa < sb ? -1 : 1
  }
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const length = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < length; i += 1) {
    const left = pa.prerelease[i]
    const right = pb.prerelease[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const result = compareIdentifiers(left, right)
    if (result !== 0) return result
  }
  return 0
}

export function versionsEqual(a: unknown, b: unknown): boolean {
  return compareVersions(normalizeVersion(a), normalizeVersion(b)) === 0
}

export function versionParity(localVersion: string | null, remoteVersion: string | null): VersionParity {
  if (!localVersion || !remoteVersion) {
    return {
      status: 'unknown',
      local: localVersion ?? null,
      remote: remoteVersion ?? null,
      same: false,
      message: {
        zh: '无法确定版本一致性（缺少本机或远端版本）。',
        en: 'Version parity is unknown (a local or remote version is missing).',
      },
    }
  }
  const same = versionsEqual(localVersion, remoteVersion)
  return {
    status: same ? 'same' : 'different',
    local: normalizeVersion(localVersion),
    remote: normalizeVersion(remoteVersion),
    same,
    message: same
      ? { zh: '远端与本机 DSH 版本一致。', en: 'The remote DSH version matches this machine.' }
      : {
          zh: `远端 DSH（${normalizeVersion(remoteVersion)}）与本机（${normalizeVersion(localVersion)}）不一致。`,
          en: `Remote DSH (${normalizeVersion(remoteVersion)}) differs from this machine (${normalizeVersion(localVersion)}).`,
        },
  }
}

/** Normalize the bootstrap.nodeVersion setting: 'auto' or a complete stable Node version. */
export function normalizeNodeVersionSetting(input: unknown): string {
  const text = typeof input === 'string' ? input.trim() : ''
  if (text === '' || /^(auto|latest)$/i.test(text)) return 'auto'
  const parsed = parseVersion(text)
  if (!parsed || parsed.prerelease.length > 0) return 'auto'
  return `${parsed.major}.${parsed.minor}.${parsed.patch}`
}

export const MIN_NODE_VERSION = '24.9.0'

export function isNodeVersionSupported(version: string | null | undefined): boolean {
  if (!version) return false
  // node -v prints "v24.22.2"; a bare "24" from a fallback should not pass.
  if (!parseVersion(version)) return false
  return compareVersions(normalizeVersion(version), MIN_NODE_VERSION) >= 0
}

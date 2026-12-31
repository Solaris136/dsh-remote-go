/** Managed Node semver range parsing and automatic version selection (pure, no SSH side effects). */
import {
  MIN_NODE_VERSION,
  compareVersions,
  isNodeVersionSupported,
  normalizeNodeVersionSetting,
  normalizeVersion,
  parseVersion,
} from './version.js'

export const MANAGED_NODE_VERSION_FALLBACK = MIN_NODE_VERSION

/** Newest Node release the plugin knows how to install and prefers when the engine range allows it. */
export const MANAGED_NODE_VERSION_PREFERRED = '26.15.1'

export function managedNodeVersionFromEngine(range: unknown, fallback: string = MANAGED_NODE_VERSION_FALLBACK): string {
  const text = String(range ?? '').trim()
  if (text === '') return normalizeVersion(fallback)
  const first = text.split('||')[0].trim()
  if (first === '' || first === '*' || first === 'latest') return normalizeVersion(fallback)
  // A strict `>` needs the next patch; `>=`, `^`, `~`, `=` and a bare version all mean that version
  // itself.
  const strict = /^>\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(first)
  if (strict && !first.startsWith('>=')) {
    return normalizeVersion(`${Number(strict[1])}.${Number(strict[2] ?? 0)}.${Number(strict[3] ?? 0) + 1}`)
  }
  const match = /(?:>=|\^|~|=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(first)
  if (!match) return normalizeVersion(fallback)
  return normalizeVersion(`${Number(match[1])}.${Number(match[2] ?? 0)}.${Number(match[3] ?? 0)}`)
}

type ComparatorOp = '>=' | '>' | '<=' | '<' | '='
interface VersionComparator {
  op: ComparatorOp
  version: [number, number, number]
}
interface VersionPattern {
  parts: (number | null)[]
  specified: number
  wildcard: boolean
}

function parseVersionPattern(input: unknown): VersionPattern | null {
  const raw = String(input ?? '')
    .trim()
    .replace(/^v/i, '')
  if (raw === '') return null
  const segments = raw.split('.')
  if (segments.length > 3) return null
  const parts: (number | null)[] = []
  let wildcard = false
  for (const segment of segments) {
    if (segment === '*' || segment === 'x' || segment === 'X') {
      wildcard = true
      parts.push(null)
      continue
    }
    if (!/^\d+$/.test(segment) || wildcard) return null
    parts.push(Number(segment))
  }
  if (parts.length === 0) return null
  const specified = parts.filter((part): part is number => part !== null).length
  return { parts, specified, wildcard }
}

function tupleOf(parts: (number | null)[]): [number, number, number] {
  return [Number(parts[0] ?? 0), Number(parts[1] ?? 0), Number(parts[2] ?? 0)]
}

function nextExclusive(pattern: VersionPattern): [number, number, number] | null {
  if (pattern.specified === 0) return null
  const [major, minor] = [Number(pattern.parts[0] ?? 0), Number(pattern.parts[1] ?? 0)]
  if (pattern.specified === 1) return [major + 1, 0, 0]
  if (pattern.specified === 2) return [major, minor + 1, 0]
  return null
}

function compileComparatorToken(token: string): VersionComparator[] | null {
  const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token)
  if (!match) return null
  const op = match[1] ?? ''
  const pattern = parseVersionPattern(match[2])
  if (!pattern) return null
  const lower = tupleOf(pattern.parts)
  const isFull = pattern.specified === 3 && !pattern.wildcard
  const any: VersionComparator[] = []

  if (op === '' || op === '=') {
    if (pattern.specified === 0) return any
    if (isFull) return [{ op: '=', version: lower }]
    const upper = nextExclusive(pattern)
    return upper
      ? [
          { op: '>=', version: lower },
          { op: '<', version: upper },
        ]
      : any
  }
  if (op === '^') {
    if (pattern.specified === 0) return any
    const [major, minor, patch] = lower
    let upper: [number, number, number]
    if (major > 0) upper = [major + 1, 0, 0]
    else if (pattern.specified === 1) upper = [1, 0, 0]
    else if (minor > 0 || pattern.specified === 2) upper = [0, minor + 1, 0]
    else upper = [0, 0, patch + 1]
    return [
      { op: '>=', version: lower },
      { op: '<', version: upper },
    ]
  }
  if (op === '~') {
    if (pattern.specified === 0) return any
    const [major, minor] = lower
    const upper: [number, number, number] = pattern.specified === 1 ? [major + 1, 0, 0] : [major, minor + 1, 0]
    return [
      { op: '>=', version: lower },
      { op: '<', version: upper },
    ]
  }
  if (op === '>=') {
    if (pattern.specified === 0) return any
    return [{ op: '>=', version: lower }]
  }
  if (op === '>') {
    if (pattern.specified === 0) return null
    if (isFull) return [{ op: '>', version: lower }]
    const next = nextExclusive(pattern)
    return next ? [{ op: '>=', version: next }] : null
  }
  if (op === '<=') {
    if (pattern.specified === 0) return any
    if (isFull) return [{ op: '<=', version: lower }]
    const next = nextExclusive(pattern)
    return next ? [{ op: '<', version: next }] : any
  }
  // strict '<' always compares against the padded lower bound, partial versions included
  if (pattern.specified === 0) return null
  return [{ op: '<', version: lower }]
}

/** Parse the semver subset DSH engine ranges use into OR groups of AND comparators; null when malformed. */
function parseNodeRange(range: unknown): VersionComparator[][] | null {
  const text = String(range ?? '').trim()
  if (text === '') return null
  const groups: VersionComparator[][] = []
  for (const rawGroup of text.split('||')) {
    let group = rawGroup.trim()
    if (group === '' || /^latest$/i.test(group)) {
      if (group === '') return null
      groups.push([])
      continue
    }
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(group)
    if (hyphen) group = `>=${hyphen[1]} <=${hyphen[2]}`
    group = group.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
    const comparators: VersionComparator[] = []
    for (const token of group.split(/\s+/)) {
      if (/^latest$/i.test(token)) continue
      const compiled = compileComparatorToken(token)
      if (!compiled) return null
      comparators.push(...compiled)
    }
    groups.push(comparators)
  }
  return groups.length === 0 ? null : groups
}

function tupleSatisfies(version: [number, number, number], comparator: VersionComparator): boolean {
  const [a, b] = [version, comparator.version]
  let order = 0
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) {
      order = a[index] < b[index] ? -1 : 1
      break
    }
  }
  switch (comparator.op) {
    case '>=':
      return order >= 0
    case '>':
      return order > 0
    case '<=':
      return order <= 0
    case '<':
      return order < 0
    case '=':
      return order === 0
  }
}

/** Whether a concrete Node version satisfies a semver range such as `^24.22.3 || >=26.13.1`. */
export function managedNodeVersionSatisfies(version: unknown, range: unknown): boolean {
  const rangeText = String(range ?? '').trim()
  if (rangeText === '') return true
  const parsed = parseVersion(version)
  if (!parsed || parsed.prerelease.length > 0) return false
  const groups = parseNodeRange(rangeText)
  if (!groups) return false
  const tuple: [number, number, number] = [parsed.major, parsed.minor, parsed.patch]
  return groups.some((comparators) => comparators.every((comparator) => tupleSatisfies(tuple, comparator)))
}

export interface ManagedNodeSelectionOptions {
  /** Versions or installations already present under the managed node directory. */
  installed?: readonly (string | { version: string })[]
  /** Preferred newest version (defaults to MANAGED_NODE_VERSION_PREFERRED). */
  preferredVersion?: unknown
  /** Legacy lower-bound fallback (defaults to MANAGED_NODE_VERSION_FALLBACK). */
  fallbackVersion?: unknown
  /** `auto` (default) or an explicit full Node version. */
  setting?: unknown
}

function installedVersions(installed: readonly (string | { version: string })[] | undefined): string[] {
  const versions: string[] = []
  for (const entry of installed ?? []) {
    const raw = typeof entry === 'string' ? entry : entry?.version
    const parsed = parseVersion(raw)
    if (!parsed || parsed.prerelease.length > 0) continue
    const normalized = normalizeVersion(raw)
    if (!versions.includes(normalized)) versions.push(normalized)
  }
  return versions
}

/**
 * Choose the managed Node version for a DSH engine range. An explicit setting wins; otherwise the
 * newest allowed candidate between the preferred release and the installed builds is returned,
 * with the legacy lower-bound fallback when neither fits.
 */
export function selectManagedNodeVersion(range: unknown, options: ManagedNodeSelectionOptions = {}): string {
  const setting = normalizeNodeVersionSetting(options.setting)
  if (setting !== 'auto') return setting
  const requestedRange = String(range ?? '').trim()
  const fallback = normalizeVersion(options.fallbackVersion ?? MANAGED_NODE_VERSION_FALLBACK)
  const legacy = normalizeVersion(managedNodeVersionFromEngine(requestedRange, fallback))
  if (requestedRange === '') return legacy
  if (!parseNodeRange(requestedRange)) return legacy
  const preferredParsed = parseVersion(options.preferredVersion)
  const preferred =
    preferredParsed && preferredParsed.prerelease.length === 0
      ? normalizeVersion(options.preferredVersion)
      : MANAGED_NODE_VERSION_PREFERRED
  const installed = installedVersions(options.installed)
    .filter((version) => isNodeVersionSupported(version) && managedNodeVersionSatisfies(version, requestedRange))
    .sort((a, b) => compareVersions(b, a))
  const candidates = [...installed]
  if (managedNodeVersionSatisfies(preferred, requestedRange)) candidates.push(preferred)
  if (candidates.length === 0) {
    if (managedNodeVersionSatisfies(legacy, requestedRange)) return legacy
    // Ranges without a usable lower bound (for example <26.13.1) fall back to the newest known release in range.
    const known = installedVersions([preferred, '24.22.3', fallback])
      .filter((version) => isNodeVersionSupported(version) && managedNodeVersionSatisfies(version, requestedRange))
      .sort((a, b) => compareVersions(b, a))
    return known[0] ?? legacy
  }
  return candidates.sort((a, b) => compareVersions(b, a))[0]
}

export function highestInstalledForRange<T extends { version: string }>(
  installed: readonly T[],
  range: unknown,
): T | null {
  const rangeText = String(range ?? '').trim()
  if (rangeText === '' || !parseNodeRange(rangeText)) return null
  const candidates = installed
    .filter((entry) => isNodeVersionSupported(entry.version) && managedNodeVersionSatisfies(entry.version, rangeText))
    .sort((a, b) => compareVersions(b.version, a.version))
  return candidates[0] ?? null
}

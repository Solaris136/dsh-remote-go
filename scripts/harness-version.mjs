// Print a DSH version CI installs: the floor declared in package.json#engines.dsh by default, or the newest release
// this repository has been exercised against (`--newest`). CI and acceptance install exactly one of them, so the
// harness a leg runs on can never drift away from what the repository claims to support.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const range = pkg?.engines?.dsh
const floor = typeof range === 'string' ? /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(range)?.[0] : null
if (!floor) {
  console.error('[harness-version] package.json engines.dsh does not declare an exact version floor')
  process.exit(1)
}
// The newest release this repository has proved itself on: bump it in the same change that verifies a newer one, so a
// stale claim fails the `newest` CI leg instead of shipping as an untested promise.
const NEWEST_TESTED = '0.3.0-rc.1'
/** Semver order, narrowed to the shapes DSH publishes: numeric core, then numeric-before-alphanumeric prerelease ids. */
function compare(a, b) {
  const part = (version) => {
    const [, core, pre] = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version) ?? []
    return { core: (core ?? '').split('.').map(Number), pre: pre ? pre.split('.') : [] }
  }
  const left = part(a)
  const right = part(b)
  for (let index = 0; index < 3; index += 1) {
    const difference = (left.core[index] ?? 0) - (right.core[index] ?? 0)
    if (difference !== 0) return difference < 0 ? -1 : 1
  }
  // A release outranks its own prereleases; otherwise compare identifiers one by one, numeric first.
  if (left.pre.length === 0 || right.pre.length === 0) {
    return left.pre.length === right.pre.length ? 0 : left.pre.length === 0 ? 1 : -1
  }
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const one = left.pre[index]
    const other = right.pre[index]
    if (one === undefined || other === undefined) return one === undefined ? -1 : 1
    if (one === other) continue
    const oneNumeric = /^\d+$/.test(one)
    const otherNumeric = /^\d+$/.test(other)
    if (oneNumeric !== otherNumeric) return oneNumeric ? -1 : 1
    return oneNumeric ? (Number(one) < Number(other) ? -1 : 1) : one < other ? -1 : 1
  }
  return 0
}
if (process.argv.includes('--newest')) {
  // The upper bound of the declared range, when it names one: anything at or above it is outside what this plugin ships
  // a claim for, so the pinned newest must stay strictly below.
  const upper = /<\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(range)?.[1] ?? null
  if (compare(NEWEST_TESTED, floor) < 0 || (upper !== null && compare(NEWEST_TESTED, upper) >= 0)) {
    console.error(`[harness-version] the newest tested version ${NEWEST_TESTED} sits outside engines.dsh (${range})`)
    process.exit(1)
  }
  console.log(NEWEST_TESTED)
} else {
  console.log(floor)
}

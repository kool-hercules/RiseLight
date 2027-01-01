// Pure checks behind scripts/release-ios.mjs, kept apart so they can be unit
// tested (tests/releaseIos.test.ts) without git, Xcode or a network.

/**
 * The API origin baked into the app. Must be given explicitly: a release that
 * silently fell back to production (or to nothing) is how a TestFlight build
 * ends up talking to the wrong backend.
 * @param {string | undefined} value NUXT_PUBLIC_MONITOR_API_BASE
 * @returns {string} the origin, without a trailing slash
 */
export const resolveApiBase = (value) => {
  if (!value || !value.trim()) {
    throw new Error('Set NUXT_PUBLIC_MONITOR_API_BASE to the deployed site origin, e.g. NUXT_PUBLIC_MONITOR_API_BASE=https://riselight.netlify.app npm run release:ios')
  }
  let url
  try {
    url = new URL(value.trim())
  } catch {
    throw new Error(`NUXT_PUBLIC_MONITOR_API_BASE is not a URL: "${value}"`)
  }
  if (url.protocol !== 'https:') {
    throw new Error(`NUXT_PUBLIC_MONITOR_API_BASE must be https, got "${value}"`)
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`NUXT_PUBLIC_MONITOR_API_BASE must be an origin only (https://host), got "${value}"`)
  }
  return url.origin
}

/**
 * The marketing version (CFBundleShortVersionString), read from package.json:
 * the one place it is set.
 * @param {{ version?: unknown }} pkg parsed package.json
 * @returns {string}
 */
export const marketingVersion = (pkg) => {
  const version = pkg.version
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`package.json "version" must be MAJOR.MINOR.PATCH (App Store versions are integers only), got ${JSON.stringify(version)}`)
  }
  return version
}

/** Entitlements every shipped build must be signed with. */
export const REQUIRED_ENTITLEMENTS = [
  'com.apple.developer.usernotifications.time-sensitive',
  'com.apple.developer.associated-domains',
  'aps-environment'
]

// What each key must hold: `true`, or for the domains the site whose
// invitation links open the app, and for push which of Apple's two services it
// is for: an archive may still say development, the upload is signed anew.
const ENTITLEMENT_VALUE = {
  'com.apple.developer.associated-domains': '<array>[\\s\\S]*?<string>applinks:riselight\\.netlify\\.app</string>[\\s\\S]*?</array>',
  'aps-environment': '<string>(?:development|production)</string>'
}

/**
 * The required entitlements missing from a signed app, given its entitlements
 * as `codesign -d --entitlements - --xml` prints them. Without Time Sensitive
 * the monitor's overnight warnings are held back by Focus, and the app can't
 * tell the parent (iOS reports the setting as not supported). Without the
 * associated domain invitation links open Safari instead of the app. Without
 * aps-environment no phone can be told of sound or motion.
 * @param {string} entitlementsXml
 * @returns {string[]}
 */
export const missingEntitlements = (entitlementsXml) =>
  REQUIRED_ENTITLEMENTS.filter(key => !new RegExp(`<key>${key.replaceAll('.', '\\.')}</key>\\s*${ENTITLEMENT_VALUE[key] ?? '<true\\s*/>'}`).test(entitlementsXml))

/**
 * Why the working tree can't be uploaded, if it can't. Uploads come only from
 * a clean `main` that matches origin/main, so every TestFlight build is a
 * commit that passed CI and can be found again.
 * @param {{ branch: string, porcelain: string, head: string, originMain: string | null }} state
 * @returns {string[]} problems, empty when the tree is releasable
 */
export const gitProblems = ({ branch, porcelain, head, originMain }) => {
  const problems = []
  if (branch !== 'main') problems.push(`on branch "${branch || '(detached HEAD)'}", not main`)
  const changed = porcelain.split('\n').filter(line => line.trim())
  if (changed.length) {
    const sample = changed.slice(0, 5).map(line => `  ${line}`).join('\n')
    problems.push(`the working tree has ${changed.length} uncommitted or untracked change(s):\n${sample}${changed.length > 5 ? '\n  ...' : ''}`)
  }
  if (!originMain) {
    problems.push('could not read origin/main (is the remote reachable?)')
  } else if (head !== originMain) {
    problems.push(`HEAD ${head.slice(0, 7)} is not origin/main ${originMain.slice(0, 7)} (pull, or push and merge first)`)
  }
  return problems
}

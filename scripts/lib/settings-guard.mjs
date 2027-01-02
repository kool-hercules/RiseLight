// Keeps the live site's settings and a test copy's apart. Used by the functions
// (netlify/functions/_lib/settingsGuard.ts), the build (scripts/check-settings.mjs)
// and the test copy's own command (scripts/test-site.mjs). See docs/test-site.md.
//
// Every test value says so itself: the database is called riselight_test, secrets start
// with "test-", LiveKit's address leads nowhere. So nobody has to know, or write down,
// what the live values are to tell that a value isn't one.
//
//   A preview, branch deploy or local run refuses every value that is not a test value.
//   The live site refuses only what is plainly a test value, and only once
//   RISELIGHT_SITE=live is set. Whatever is unclear counts as the live site: a doubt
//   must never keep somebody's monitor from working.
//
// Problems name settings, never what is in them.

export const TEST_DATABASE = 'riselight_test'
/** Reserved by RFC 2606: it can never be anybody's address. */
export const NO_LIVEKIT = 'wss://no-livekit.invalid'
export const TEST_SERVICE = 'riselight-connection-test'

const urlOf = value => {
  try {
    return new URL(value)
  } catch {
    return null
  }
}
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])
const startsWithTest = value => value.startsWith('test-')

const isTestDatabase = value => urlOf(value)?.pathname === `/${TEST_DATABASE}`
// Anything else after the "?" could name another server or database.
const HARMLESS_OPTIONS = new Set(['sslmode', 'channel_binding'])
const isOnlyTestDatabase = value => isTestDatabase(value) && /^postgres(ql)?:$/.test(urlOf(value).protocol) &&
  [...urlOf(value).searchParams.keys()].every(option => HARMLESS_OPTIONS.has(option))

const isNowhere = value => urlOf(value)?.hostname.endsWith('.invalid') === true
const isLocal = value => LOCAL.has(urlOf(value)?.hostname ?? '')
const isTestService = value => urlOf(value)?.hostname.startsWith(`${TEST_SERVICE}.`) === true

/** `fits`: may be used by a test copy. `isTest`: can only be a test value. */
const RULES = [
  { names: /^DATABASE_URL$/, fits: isOnlyTestDatabase, isTest: isTestDatabase },
  // Also the second key while the first is being replaced. USE_NEXT is no key, only a switch.
  { names: /^CREDENTIAL_PEPPER_USE_NEXT$/, fits: value => value === '1', isTest: () => false },
  { names: /^CREDENTIAL_PEPPER(?!_USE_NEXT$)/, fits: startsWithTest, isTest: startsWithTest },
  { names: /^LIVEKIT_URL$/, fits: value => isNowhere(value) || isLocal(value), isTest: isNowhere },
  // Tokens made with the live key open live rooms, whatever address is beside it.
  { names: /^LIVEKIT_API_(KEY|SECRET)$/, fits: startsWithTest, isTest: startsWithTest },
  { names: /^CONNECTION_SERVICE_URL$/, fits: value => isTestService(value) || isLocal(value), isTest: isTestService }
]

const settingsWhere = (env, isWrong) => Object.entries(env)
  .filter(([name, value]) => value && RULES.some(rule => rule.names.test(name) && isWrong(rule, value)))
  .map(([name]) => name).sort()

/** The settings that don't belong in a test copy. One that isn't set can't reach anything. */
export const notTestValues = env => settingsWhere(env, (rule, value) => !rule.fits(value))
/** The settings that are plainly a test copy's. */
export const testValues = env => settingsWhere(env, (rule, value) => rule.isTest(value))

/** Any of these means that Netlify runs this, and not somebody's own computer. */
const HOSTED = ['SITE_ID', 'AWS_LAMBDA_FUNCTION_NAME', 'LAMBDA_TASK_ROOT', 'NETLIFY']

/**
 * 'live' or 'test'. `deploy` is Netlify's word about the running deploy: `context.deploy`
 * in a function, the CONTEXT variable in a build. A published deploy is what visitors get.
 */
export const siteKind = (deploy, env) => {
  if (deploy?.published === true || deploy?.context === 'production') return 'live'
  if (deploy?.context || env.NETLIFY_DEV === 'true') return 'test'
  return env.RISELIGHT_SITE === 'live' || HOSTED.some(name => env[name]) ? 'live' : 'test'
}

/** What is wrong, in words for a log. `refuse`: don't run. Null if nothing is. */
export const settingsProblem = (deploy, env) => {
  if (siteKind(deploy, env) === 'test') {
    const names = notTestValues(env)
    return names.length ? { refuse: true, text: `Refusing to run: this is not the live site, and these are not test values: ${names.join(', ')}. See docs/test-site.md` } : null
  }
  const names = testValues(env)
  if (!names.length) return null
  return env.RISELIGHT_SITE === 'live'
    ? { refuse: true, text: `Refusing to run: this is the live site, and these are test values: ${names.join(', ')}. See docs/test-site.md` }
    : { refuse: false, text: `These are test values: ${names.join(', ')}. The live site would refuse them (RISELIGHT_SITE is not set)` }
}

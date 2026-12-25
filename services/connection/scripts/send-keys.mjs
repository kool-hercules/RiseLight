// Makes the key pair the site and this service share, and gives each side its
// half through the sign-ins already on this Mac: the public half to Cloudflare,
// the private half to Netlify. Run it again to replace both, but only while no
// family is switched on.
//
//   npm run send-keys -- <Netlify site name> <service address>
//
// The private half is never printed, written to a file or passed to another
// program. It goes to Netlify's API from here, in one request, because
// Netlify's own tool takes values as arguments, which other programs on this
// Mac can read and which the tool includes in its usage reports.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeKeys } from './keys.mjs'

const API = 'https://api.netlify.com/api/v1'

const stop = message => {
  console.error(message)
  process.exit(1)
}

const options = process.argv.slice(2)
const alsoBuilds = options.includes('--also-builds')
const [site, address, ...extra] = options.filter(option => option !== '--also-builds')
if (!/^[a-z0-9-]+$/i.test(site ?? '') || !/^https:\/\/[^/\s]+$/.test(address ?? '') || extra.length) {
  stop('Usage: npm run send-keys -- <Netlify site name> <service address, starting https:// and with no / at the end>')
}

const netlifySignIn = () => {
  const file = join(homedir(), 'Library/Preferences/netlify/config.json')
  if (!existsSync(file)) return null
  const { userId, users } = JSON.parse(readFileSync(file, 'utf8'))
  return users?.[userId]?.auth?.token ?? null
}
const token = netlifySignIn()
if (!token) stop('Netlify is not signed in on this Mac. Run `netlify login`, then this again.')

/** Netlify's answer, or null for "no such thing". Says only the status of anything else: a reply could repeat a value. */
const netlify = async (what, method, path, body) => {
  const response = await fetch(API + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000)
  }).catch(() => stop(`${what}: Netlify could not be reached.`))
  if (response.status === 404) return null
  if (!response.ok) stop(`${what}: Netlify refused (${response.status}).${what === KEY && !alsoBuilds ? ` ${NEEDS_BUILDS}` : ''}`)
  return response.status === 204 ? {} : response.json()
}

const KEY = 'CONNECTION_SIGNING_KEY'
const NEEDS_BUILDS = 'Limiting a value to Functions may need a paid Netlify plan. Adding --also-builds lets production builds read the key too: ask the owner first.'

const found = await netlify('The site', 'GET', `/sites/${site}.netlify.app`)
if (!found) stop(`There is no Netlify site called ${site} here.`)
const variable = name => `/accounts/${found.account_id}/env${name ? `/${name}` : ''}?site_id=${found.id}`

/** Production only: deploy previews use the real database. */
const setOnNetlify = async (key, value, scopes, secret) => {
  const body = { key, scopes, is_secret: secret, values: [{ context: 'production', value }] }
  const exists = await netlify(key, 'GET', variable(key))
  const saved = exists ? await netlify(key, 'PUT', variable(key), body) : (await netlify(key, 'POST', variable(), [body]))?.[0]
  // Believe what Netlify says it stored, not what was asked for.
  if (!saved?.scopes || saved.scopes.some(scope => !scopes.includes(scope))) {
    await netlify(key, 'DELETE', variable(key))
    stop(`${key}: Netlify would have used it in more places than asked, so it was removed again. ${secret ? NEEDS_BUILDS : ''}`)
  }
  console.log(`${key} on Netlify: done`)
}

const { publicKey, signingKey } = makeKeys()
await setOnNetlify(KEY, signingKey, alsoBuilds ? ['builds', 'functions', 'runtime'] : ['functions'], true)
await setOnNetlify('CONNECTION_SERVICE_URL', address, ['builds', 'functions', 'runtime', 'post_processing'], false)

// This package's own Wrangler, never one installed elsewhere. It reads the
// value from its input, and only ever gets the public half.
const { status } = spawnSync(
  process.execPath,
  [fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url)), 'secret', 'put', 'CONNECTION_PUBLIC_KEY'],
  { input: publicKey, stdio: ['pipe', 'ignore', 'ignore'], cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } }
)
if (status !== 0) stop('CONNECTION_PUBLIC_KEY on Cloudflare: failed. The two halves no longer match, so run this again before switching any family on.')
console.log('CONNECTION_PUBLIC_KEY on Cloudflare: done')
console.log('Netlify uses these from its next production deploy.')

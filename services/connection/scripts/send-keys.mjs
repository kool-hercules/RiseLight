// Makes the key pair the site and this service share, and gives each side its
// half through the sign-ins already on this Mac: the public half to Cloudflare,
// the private half to Netlify.
//
//   npm run send-keys -- <Netlify site name> <service address>
//   npm run send-keys -- --check <Netlify site name>     changes nothing
//
// Run it again to change the keys, also while families are switched on: the
// service takes the new half first and keeps accepting the old one until that is
// deleted (HOSTING.md, "Changing the keys").
//
// The private half is never printed, written to a file or passed to another
// program. It goes to Netlify's API from here, in one request, because
// Netlify's own tool takes values as arguments, which other programs on this
// Mac can read and which the tool includes in its usage reports. For the same
// reason no error is ever printed as it came: it could repeat what was sent.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeKeys } from './keys.mjs'

const API = 'https://api.netlify.com/api/v1'
const KEY = 'CONNECTION_SIGNING_KEY'
const PUBLIC_KEY = 'CONNECTION_PUBLIC_KEY'
const NEEDS_BUILDS = 'Limiting a value to Functions may need a paid Netlify plan. Adding --also-builds lets production builds (and what Netlify calls "runtime") read the key too: ask the owner first.'

const stop = message => {
  console.error(message)
  process.exit(1)
}

const options = process.argv.slice(2)
const alsoBuilds = options.includes('--also-builds')
const onlyCheck = options.includes('--check')
const [site, address, ...extra] = options.filter(option => !['--also-builds', '--check'].includes(option))
if (!/^[a-z0-9-]+$/i.test(site ?? '') || (onlyCheck ? address : !/^https:\/\/[^/\s]+$/.test(address ?? '')) || extra.length) {
  stop('Usage: npm run send-keys -- <Netlify site name> <service address, starting https:// and with no / at the end>\n   or: npm run send-keys -- --check <Netlify site name>')
}

/** Where Netlify's tool keeps its sign-in, if it was told not to use the Mac's keychain. */
const netlifySignIn = () => {
  try {
    const { userId, users } = JSON.parse(readFileSync(join(homedir(), 'Library/Preferences/netlify/config.json'), 'utf8'))
    const token = users[userId].auth.token
    return typeof token === 'string' && token ? token : null
  } catch {
    return null
  }
}
const token = netlifySignIn()
if (!token) {
  stop('No Netlify sign-in was found in its settings file on this Mac. Netlify now keeps it in the keychain, where this script can\'t read it. Run this, then try again:\n  NETLIFY_USE_LEGACY_AUTH_STORAGE=1 netlify login')
}

/** Netlify's answer: its status, and its content if that could be read. Status 0 if there was no answer. */
const netlify = async (method, path, body) => {
  try {
    const response = await fetch(API + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    })
    return { status: response.status, content: response.ok && response.status !== 204 ? await response.json().catch(() => null) : null }
  } catch {
    return { status: 0, content: null }
  }
}
const said = status => status ? `Netlify answered ${status}` : 'Netlify could not be reached'

const found = await netlify('GET', `/sites/${site}.netlify.app`)
if (found.status === 404) stop(`There is no Netlify site called ${site} here.`)
if (!found.content?.id || !found.content.account_id) stop(`The site: ${said(found.status)}. Nothing was changed.`)
const variable = name => `/accounts/${found.content.account_id}/env${name ? `/${name}` : ''}?site_id=${found.content.id}`

if (onlyCheck) {
  console.log(`Netlify is signed in and knows ${site}.`)
  process.exit(0)
}

/** Stops, saying whether the value is still there as far as Netlify will tell. */
const giveUp = async (key, why, replacing) => {
  const { status } = await netlify('GET', variable(key))
  stop(`${key}: ${why} ${status === 404
    ? 'It is not stored on Netlify.'
    : `It MAY STILL BE STORED on Netlify. Remove it with:\n  netlify env:unset ${key} --site ${site}\nand check in Netlify's site settings, under environment variables, that it is gone.`}${replacing
    ? '\nThe site was already using an earlier value, which may be gone. Until its next deploy nothing changes. Run this script again BEFORE any deploy, or the service will be off for every family after it.'
    : ''}`)
}

/** Production only: deploy previews use the real database. */
const setOnNetlify = async (key, value, scopes, secret) => {
  const body = { key, scopes, is_secret: secret, values: [{ context: 'production', value }] }
  const before = await netlify('GET', variable(key))
  if (before.status !== 404 && !before.content) stop(`${key}: ${said(before.status)}. It was not sent.`)
  const { status } = before.content ? await netlify('PUT', variable(key), body) : await netlify('POST', variable(), [body])
  if (status < 200 || status > 299) {
    await giveUp(key, `${said(status)}.${secret && !alsoBuilds && status >= 400 && status < 500 ? ` ${NEEDS_BUILDS}` : ''}`, Boolean(before.content))
  }
  // Believe what Netlify says it stored, not what was asked for. It spells
  // post_processing in two ways.
  const { content } = await netlify('GET', variable(key))
  const stored = Array.isArray(content?.scopes) ? content.scopes.map(scope => String(scope).replace('-', '_')) : []
  const right = stored.every(scope => scopes.includes(scope)) && scopes.every(scope => stored.includes(scope)) &&
    (!secret || content.is_secret === true) &&
    Array.isArray(content.values) && content.values.length > 0 && content.values.every(({ context }) => context === 'production')
  if (!right) {
    await netlify('DELETE', variable(key))
    await giveUp(key, `Netlify did not confirm that it is stored ${secret ? 'as a secret, ' : ''}for production, everywhere it is needed and nowhere else, so it was to be removed again.${secret && !alsoBuilds ? ` ${NEEDS_BUILDS}` : ''}`, Boolean(before.content))
  }
  console.log(`${key} on Netlify: done`)
}

/** This package's own Wrangler, never one installed elsewhere. It only ever gets the public half. */
const wrangler = (args, input = '') => spawnSync(
  process.execPath,
  [fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url)), ...args],
  {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }
  }
)
const publicKeysThere = () => {
  const { status, stdout } = wrangler(['secret', 'list', '--format', 'json'])
  try {
    return status === 0 ? JSON.parse(stdout).map(({ name }) => name).filter(name => name.startsWith(PUBLIC_KEY)) : null
  } catch {
    return null
  }
}

const older = publicKeysThere()
if (!older) stop('Cloudflare: the service was not found. Sign in and deploy it first. Nothing was changed.')

// The date tells which half is newer. The service accepts all of them, so
// whichever private half the site is using at any moment works.
const { publicKey, signingKey } = makeKeys()
const name = `${PUBLIC_KEY}_${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`
if (wrangler(['secret', 'put', name], publicKey).status !== 0) stop(`${name} on Cloudflare: failed. Nothing was sent to Netlify, and any earlier keys still work. Run this again.`)
console.log(`${name} on Cloudflare: done`)

await setOnNetlify(KEY, signingKey, alsoBuilds ? ['builds', 'functions', 'runtime'] : ['functions'], true)
await setOnNetlify('CONNECTION_SERVICE_URL', address, ['builds', 'functions', 'runtime', 'post_processing'], false)

console.log('Netlify uses these from its next production deploy.')
if (older.length) {
  console.log(`The service still accepts the earlier key. 12 hours after that deploy, delete its public half:\n${
    older.map(item => `  npm run wrangler -- secret delete ${item}`).join('\n')}`)
}

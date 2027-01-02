// The test copy of RiseLight: its settings, its made-up families, and whether a deploy
// of it works. How to use it: docs/test-site.md.
//
//   npm run test-site -- settings                       makes .env.test-site.local
//   npm run test-site -- migrate                        applies new migrations to what is there
//   npm run test-site -- fill                           the same, and makes the made-up families anew
//   npm run test-site -- reset                          empties the database first
//   npm run test-site -- build                          builds the site for it, on this computer
//   npm run test-site -- check <address> --old <address or folder of an older build>
//   npm run test-site -- open <address> <device>        a browser as one of the made-up devices,
//                                                       or as somebody new with the `invitation`
//
// All but `settings` refuse to run with any value that is not a test value, and none of
// them shows one.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import pg from 'pg'
import { makeKeys } from '../services/connection/scripts/keys.mjs'
import { migrate } from './lib/migrations.mjs'
import { NO_LIVEKIT, notTestValues, TEST_DATABASE, TEST_SERVICE } from './lib/settings-guard.mjs'
import { devicesFor, fill, inviteFor, NOBODY } from './lib/test-families.mjs'

const FILE = '.env.test-site.local'
const stop = (message, code = 1) => {
  console.error(message)
  process.exit(code)
}
const usage = () => stop('Usage: npm run test-site -- settings | migrate | fill | reset | build | check <address> --old <address or folder> | open <address> <device>', 2)

const makeSettings = () => {
  const secret = () => `test-${randomBytes(48).toString('base64url')}`
  const { publicKey, signingKey } = makeKeys()
  const lines = [
    '# The test copy of RiseLight (docs/test-site.md). Never the live site\'s values.',
    '# To fill in: the test project\'s connection string, pooled.',
    'DATABASE_URL=',
    `# To fill in: https://${TEST_SERVICE}.<name>.workers.dev`,
    'CONNECTION_SERVICE_URL=',
    `CREDENTIAL_PEPPER=${secret()}`,
    `CONNECTION_SIGNING_KEY=${signingKey}`,
    '# For the connection service only.',
    `CONNECTION_PUBLIC_KEY=${publicKey}`,
    '# No LiveKit: an address that leads nowhere, and only a family that doesn\'t exist may use it.',
    `LIVEKIT_URL=${NO_LIVEKIT}`,
    'LIVEKIT_API_KEY=test-none',
    `LIVEKIT_API_SECRET=${secret()}`,
    `LIVEKIT_HOUSEHOLDS=${NOBODY}`
  ]
  try {
    // Only for this user, and never over older ones: the test database goes with its key.
    writeFileSync(FILE, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    stop(error.code === 'EEXIST' ? `${FILE} is already there. Nothing was changed.` : `${FILE} could not be written.`)
  }
  console.log(`Made ${FILE}. Fill in DATABASE_URL and CONNECTION_SERVICE_URL there.`)
}

/** The settings, all of them test values, or the end. */
const settings = (...needed) => {
  if (existsSync(FILE)) process.loadEnvFile(FILE)
  const wrong = notTestValues(process.env)
  if (wrong.length) stop(`Refusing to run: these are not test values: ${wrong.join(', ')}. See docs/test-site.md`)
  const missing = needed.filter(name => !process.env[name])
  if (missing.length) stop(`Set ${missing.join(' and ')} in ${FILE} first.`)
  return process.env
}

const onDatabase = async work => {
  const { DATABASE_URL, CREDENTIAL_PEPPER } = settings('DATABASE_URL', 'CREDENTIAL_PEPPER')
  const client = new pg.Client({ connectionString: DATABASE_URL })
  // Its errors can name the server and the user.
  const failed = error => stop(`The test database said no (${error.code ?? error.name}).`)
  await client.connect().catch(failed)
  try {
    // The server's own word, beside the address.
    const { rows } = await client.query('select current_database() as name')
    if (rows[0].name !== TEST_DATABASE) stop(`Refusing to run: this database is not called ${TEST_DATABASE}.`)
    await work(client, CREDENTIAL_PEPPER)
  } finally {
    await client.end()
  }
}

const bringUpToDate = async client => {
  for (const file of await migrate(client)) console.log(`applied ${file}`)
}
const fillIt = async (client, pepper) => {
  await bringUpToDate(client)
  await fill(client, pepper)
  console.log(`The made-up families are ready. Devices: ${Object.keys(devicesFor(pepper)).join(', ')}`)
}

const addressOf = text => {
  const url = URL.canParse(text ?? '') ? new URL(text) : null
  if (!url || !/^https?:$/.test(url.protocol) || url.pathname !== '/' || url.search) usage()
  return url.origin
}

const [command, ...rest] = process.argv.slice(2)
switch (command) {
  case 'settings':
    makeSettings()
    break
  case 'migrate':
    await onDatabase(bringUpToDate)
    console.log('The test database is up to date.')
    break
  case 'fill':
    await onDatabase(fillIt)
    break
  case 'reset':
    await onDatabase(async (client, pepper) => {
      await client.query('drop schema public cascade')
      await client.query('create schema public')
      await fillIt(client, pepper)
    })
    break
  case 'build': {
    const { CONNECTION_SERVICE_URL, LIVEKIT_URL, PATH, HOME } = settings('CONNECTION_SERVICE_URL', 'LIVEKIT_URL')
    // Only what the pages need: no secret is near a build. As a branch deploy, so that
    // Netlify's own review bar isn't blocked there (scripts/security-headers.mjs).
    const { status } = spawnSync('npm', ['run', 'generate'], { stdio: 'inherit', env: { PATH, HOME, CONNECTION_SERVICE_URL, LIVEKIT_URL, CONTEXT: 'branch-deploy' } })
    process.exitCode = status ?? 1
    break
  }
  case 'check': {
    const [address, flag, old, ...extra] = rest
    if (flag !== '--old' || !old || extra.length) usage()
    const { CREDENTIAL_PEPPER } = settings('CREDENTIAL_PEPPER')
    const { checkSite } = await import('./lib/test-site-check.mjs')
    if (!await checkSite({ address: addressOf(address), old: /^https?:/.test(old) ? addressOf(old) : old, pepper: CREDENTIAL_PEPPER })) process.exitCode = 1
    break
  }
  case 'open': {
    const [address, name] = rest
    const origin = addressOf(address)
    const { CREDENTIAL_PEPPER } = settings('CREDENTIAL_PEPPER')
    const { openAs, openInvitation } = await import('./lib/test-site-check.mjs')
    if (name === 'invitation') {
      await openInvitation(origin, inviteFor(CREDENTIAL_PEPPER).token)
      break
    }
    const devices = devicesFor(CREDENTIAL_PEPPER)
    if (!devices[name]) stop(`Devices: ${Object.keys(devices).join(', ')}, or invitation`, 2)
    await openAs(origin, devices[name].credential)
    break
  }
  default:
    usage()
}

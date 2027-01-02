// The test copy of RiseLight: its settings, its made-up families, and whether a deploy
// of it works. How to use it: docs/test-site.md.
//
//   npm run test-site -- settings                       makes .env.test-site.local
//   npm run test-site -- migrate                        applies new migrations to what is there
//   npm run test-site -- fill                           the same, and makes the made-up families anew
//   npm run test-site -- reset                          empties the database first
//   npm run test-site -- build                          builds the site for it, on this computer
//   npm run test-site -- send <project>                 gives the test project on Netlify its settings
//   npm run test-site -- deploy <project>               puts the built site there
//   npm run test-site -- check <address> --old <address or folder of an older build>
//   npm run test-site -- open <address> <device>        a browser as one of the made-up devices,
//                                                       or as somebody new with the `invitation`
//
// All but `settings` refuse to run with any value that is not a test value, and none of
// them shows one.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import pg from 'pg'
import { makeKeys } from '../services/connection/scripts/keys.mjs'
import { netlifyApi, netlifySignIn, NO_SIGN_IN } from '../services/connection/scripts/netlify.mjs'
import { migrate } from './lib/migrations.mjs'
import { NO_LIVEKIT, notTestValues, TEST_DATABASE, TEST_SERVICE } from './lib/settings-guard.mjs'
import { devicesFor, fill, inviteFor, NOBODY } from './lib/test-families.mjs'
import { findTestProject, Refused, sendSettings, settingsToSend } from './lib/test-project.mjs'

const FILE = '.env.test-site.local'
const stop = (message, code = 1) => {
  console.error(message)
  process.exit(code)
}
const usage = () => stop('Usage: npm run test-site -- settings | migrate | fill | reset | build | send <project> | deploy <project> | check <address> --old <address or folder> | open <address> <device>', 2)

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
    '# Stays here: what the made-up devices\' secrets are made from.',
    `TEST_DEVICES_KEY=${secret()}`,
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
  const { DATABASE_URL, CREDENTIAL_PEPPER, CREDENTIAL_PEPPER_NEXT, TEST_DEVICES_KEY } = settings('DATABASE_URL', 'CREDENTIAL_PEPPER', 'TEST_DEVICES_KEY')
  const client = new pg.Client({ connectionString: DATABASE_URL })
  // Its errors can name the server and the user.
  const failed = error => stop(`The test database said no (${error.code ?? error.name}).`)
  await client.connect().catch(failed)
  try {
    // The server's own word, beside the address.
    const { rows } = await client.query('select current_database() as name')
    if (rows[0].name !== TEST_DATABASE) stop(`Refusing to run: this database is not called ${TEST_DATABASE}.`)
    await work(client, {
      pepper: CREDENTIAL_PEPPER, devicesKey: TEST_DEVICES_KEY,
      // A key made for a replacement marks its hashes, which fill() doesn't.
      replacing: Boolean(CREDENTIAL_PEPPER_NEXT) || CREDENTIAL_PEPPER.includes('rlkey_')
    })
  } finally {
    await client.end()
  }
}

const bringUpToDate = async client => {
  for (const file of await migrate(client)) console.log(`applied ${file}`)
}
const mayFill = ({ replacing }) => {
  if (replacing) stop(`The made-up devices can only be filled in with a plain test-… key, not one that starts with test-rlkey_, and not while a key is being replaced: they wouldn't get in. Put the first CREDENTIAL_PEPPER back in ${FILE}, without CREDENTIAL_PEPPER_NEXT. Nothing was changed.`)
}
const fillIt = async (client, keys) => {
  mayFill(keys)
  const { pepper, devicesKey } = keys
  await bringUpToDate(client)
  await fill(client, pepper, devicesKey)
  console.log(`The made-up families are ready. Devices: ${Object.keys(devicesFor(devicesKey)).join(', ')}`)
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
    await onDatabase(async (client, keys) => {
      mayFill(keys)
      await client.query('drop schema public cascade')
      await client.query('create schema public')
      await fillIt(client, keys)
    })
    break
  case 'build': {
    const { CONNECTION_SERVICE_URL, LIVEKIT_URL, PATH, HOME } = settings('CONNECTION_SERVICE_URL', 'LIVEKIT_URL')
    // Only what the pages need: no secret is near a build. As a branch deploy, so that
    // Netlify's own review bar isn't blocked there (scripts/security-headers.mjs). The
    // empty address counts before one in .env, which would send every call to that site.
    const { status } = spawnSync('npm', ['run', 'generate'], { stdio: 'inherit', env: { PATH, HOME, CONNECTION_SERVICE_URL, LIVEKIT_URL, NUXT_PUBLIC_MONITOR_API_BASE: '', CONTEXT: 'branch-deploy' } })
    process.exitCode = status ?? 1
    break
  }
  case 'send':
  case 'deploy': {
    const [project, ...extra] = rest
    if (!project || extra.length) usage()
    if (!existsSync(FILE)) stop(`There is no ${FILE}. Nothing was sent.`)
    const token = netlifySignIn()
    if (!token) stop(NO_SIGN_IN)
    const api = netlifyApi(token)
    try {
      // From the file alone: nothing that happens to be set in this shell.
      const toSend = settingsToSend(parseEnv(readFileSync(FILE, 'utf8')))
      for (const name of ['DATABASE_URL', 'CREDENTIAL_PEPPER', 'CONNECTION_SERVICE_URL']) if (!toSend[name]) throw new Refused(`Set ${name} in ${FILE} first. Nothing was sent.`)
      if (command === 'send') {
        await sendSettings(api, project, toSend)
      } else {
        const { id, there } = await findTestProject(api, project, toSend)
        if (Object.keys(toSend).some(name => !there.includes(name))) throw new Refused(`Run "npm run test-site -- send ${project}" first. Nothing was deployed.`)
        const built = name => existsSync(`.output/public/${name}`) ? readFileSync(`.output/public/${name}`, 'utf8') : stop('Run "npm run test-site -- build" first. Nothing was deployed.')
        const { reachesElsewhere } = await import('./lib/test-site-check.mjs')
        const elsewhere = reachesElsewhere(built('index.html'), built('_headers'), `https://test--${project}.netlify.app`)
        if (elsewhere.length) throw new Refused('This build names another site. Run "npm run test-site -- build" first. Nothing was deployed.')
        // Never --prod: it stays out of reach of the job that runs every 5 minutes.
        const { status } = spawnSync('netlify', ['deploy', '--no-build', '--dir', '.output/public', '--functions', 'netlify/functions', '--alias', 'test', '--site', id], { stdio: 'inherit' })
        if (status !== 0) stop('The deploy failed.')
        console.log(`Next: npm run test-site -- check https://test--${project}.netlify.app --old <address or folder of an older build>`)
      }
    } catch (error) {
      // Any other error could repeat what was sent.
      stop(error instanceof Refused ? error.message : 'That failed for a reason that isn\'t shown here. Run it again before you deploy.')
    }
    break
  }
  case 'check': {
    const [address, flag, old, ...extra] = rest
    if (flag !== '--old' || !old || extra.length) usage()
    const { TEST_DEVICES_KEY } = settings('TEST_DEVICES_KEY')
    const { checkSite } = await import('./lib/test-site-check.mjs')
    if (!await checkSite({ address: addressOf(address), old: /^https?:/.test(old) ? addressOf(old) : old, key: TEST_DEVICES_KEY })) process.exitCode = 1
    break
  }
  case 'open': {
    const [address, name] = rest
    const origin = addressOf(address)
    const { TEST_DEVICES_KEY } = settings('TEST_DEVICES_KEY')
    const { openAs, openInvitation } = await import('./lib/test-site-check.mjs')
    if (name === 'invitation') {
      await openInvitation(origin, inviteFor(TEST_DEVICES_KEY).token)
      break
    }
    const devices = devicesFor(TEST_DEVICES_KEY)
    if (!devices[name]) stop(`Devices: ${Object.keys(devices).join(', ')}, or invitation`, 2)
    await openAs(origin, devices[name].credential)
    break
  }
  default:
    usage()
}

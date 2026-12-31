// Reads the key file downloaded from Apple and sends it straight to Netlify, for
// production only, through the Netlify sign-in already on this Mac:
//
//   npm run send-apple-push-key -- <Netlify site name> <the .p8 file>
//
// The key is never printed, written to another file or passed to another program.
// It stops if Netlify already has one, and asks before it sends anything.
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { netlifyApi, netlifySignIn, NO_SIGN_IN } from '../services/connection/scripts/netlify.mjs'
import { readKeyFile, storePushKey } from './lib/apple-push-key.mjs'

const stop = message => {
  console.error(message)
  process.exit(1)
}

const options = process.argv.slice(2)
const [site, path, ...extra] = options.filter(option => option !== '--also-builds')
if (!/^[a-z0-9-]+$/i.test(site ?? '') || !path || extra.length) stop('Usage: npm run send-apple-push-key -- <Netlify site name> <the .p8 file>')

/** Only a typed yes counts, not the end of the input. */
const confirm = (id, unknown) => new Promise(resolve => {
  if (unknown.length) console.log(`Netlify didn't say whether ${unknown.join(' or ')} is already set for the whole team. Look in the team's settings, under environment variables.`)
  const lines = createInterface({ input: process.stdin, output: process.stdout })
  lines.once('close', () => resolve(false))
  lines.question(`The key's ID is ${id}. In Apple's developer account, under Keys, open the key with this ID.\nDoes it say Apple Push Notifications service (APNs)? Type yes to send it to Netlify: `, answer => {
    resolve(answer.trim().toLowerCase() === 'yes')
    lines.close()
  })
})

let text = ''
try {
  text = readFileSync(path, 'utf8')
} catch {
  stop('That file can\'t be read.')
}
try {
  const file = readKeyFile(basename(path), text)
  const token = netlifySignIn()
  if (!token) stop(NO_SIGN_IN)
  await storePushKey(netlifyApi(token), site, file, confirm, options.includes('--also-builds'))
} catch (error) {
  // Only what the two above say, which never has the key in it.
  stop(error.message)
}
console.log('Done: Netlify has the key, for production only, and uses it from the next production deploy.\nKeep the file in your password manager, as Apple gives it only once, and delete it from Downloads.')

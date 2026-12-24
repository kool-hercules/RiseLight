// Makes the key pair the site and this service share, and gives each side its
// half through the sign-ins already on this machine: the public half to
// Cloudflare, the private half to Netlify. Neither is printed or written to a
// file. Run it again to replace both, but only while no family is switched on.
//
//   npm run send-keys -- <Netlify site name> <service address>
import { spawnSync } from 'node:child_process'
import { makeKeys } from './keys.mjs'

const [site, address] = process.argv.slice(2)
if (!site || !/^https:\/\/[^/]+$/.test(address ?? '')) {
  console.error('Usage: npm run send-keys -- <Netlify site name> <service address, starting https:// and with no / at the end>')
  process.exit(1)
}

/** Says only whether it worked: the command's own output could repeat a value. */
const run = (what, command, args, input) => {
  const { status, error } = spawnSync(command, args, { input: input ?? '', stdio: ['pipe', 'ignore', 'ignore'] })
  if (status !== 0) {
    console.error(`${what}: failed (${error?.code ?? `exit ${status}`}). Nothing is switched on, so it is safe to run this again.`)
    process.exit(1)
  }
  console.log(`${what}: done`)
}
// Production only: deploy previews use the real database.
const setOnNetlify = (name, value, ...options) =>
  run(`${name} on Netlify`, 'netlify', ['env:set', name, value, '--context', 'production', '--site', site, '--force', ...options])

const { publicKey, signingKey } = makeKeys()
run('CONNECTION_PUBLIC_KEY on Cloudflare', 'wrangler', ['secret', 'put', 'CONNECTION_PUBLIC_KEY'], publicKey)
setOnNetlify('CONNECTION_SERVICE_URL', address)
setOnNetlify('CONNECTION_SIGNING_KEY', signingKey, '--secret')
console.log('Netlify uses these from its next deploy.')

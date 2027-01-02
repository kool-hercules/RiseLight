// The key behind every device's link (docs/KEYS.md). It goes nowhere but where
// you send it: nothing here is saved, or sent to anybody.
//
//   npm run new-credential-key               a new key, on the clipboard (on a Mac)
//   npm run check-credential-key             which key is on the clipboard, without showing it
//   npm run --silent new-credential-key -- --print   on the screen or into a pipe instead
//
// --test, after the "--": a made-up one for a test copy of the site.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describeKey, newKey } from './lib/credential-key.mjs'

const stop = text => {
  console.error(text)
  process.exit(1)
}
const clipboard = () => {
  const { status, stdout } = spawnSync('pbpaste', { encoding: 'utf8' })
  return status === 0 ? stdout : null
}

const [what, ...options] = process.argv.slice(2)
const known = { new: ['--print', '--test'], check: [] }[what]
if (!known || options.some(option => !known.includes(option))) {
  stop('Usage: npm run new-credential-key [-- --print] [--test]\n       npm run check-credential-key')
}
if (what === 'new') {
  const key = newKey({ forTest: options.includes('--test') })
  if (options.includes('--print')) {
    process.stdout.write(key)
    // To the screen only, never along with the key.
    if (process.stdout.isTTY) console.error('\nThis is a key. Put it in your password manager and clear this window.')
  } else {
    spawnSync('pbcopy', { input: key })
    // Read back: an empty clipboard must not go into Netlify as the new key.
    if (clipboard() !== key) stop('NO KEY WAS MADE: it did not get onto the clipboard. Change nothing in Netlify. See docs/KEYS.md')
    console.log(`The new key is on the clipboard. Save it in your password manager now.\n${describeKey(key).text}`)
  }
} else {
  // Typed in a window it reads the clipboard. Otherwise whatever it is given.
  const text = process.stdin.isTTY ? clipboard() : readFileSync(0, 'utf8')
  if (text === null) stop('The clipboard could not be read.')
  const { ok, text: said } = describeKey(text)
  console.log(said)
  process.exit(ok ? 0 : 1)
}

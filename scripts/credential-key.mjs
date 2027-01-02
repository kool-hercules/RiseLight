// The key behind every device's link (docs/KEYS.md). It goes nowhere but where
// you send it: nothing here is saved, or sent to anybody.
//
//   npm run --silent new-credential-key | pbcopy     a new key, on the clipboard
//   pbpaste | npm run --silent check-credential-key  which key a copy is, without showing it
import { readFileSync } from 'node:fs'
import { describeKey, newKey } from './lib/credential-key.mjs'

const [what] = process.argv.slice(2)
if (what === 'new') {
  process.stdout.write(newKey())
  // To the screen only, never along with the key.
  if (process.stdout.isTTY) console.error('\nThis is a key. Put it in your password manager and clear this window.')
} else if (what === 'check') {
  const { ok, text } = describeKey(readFileSync(0, 'utf8'))
  console.log(text)
  process.exit(ok ? 0 : 1)
} else {
  console.error('Usage: npm run --silent new-credential-key | pbcopy\n       pbpaste | npm run --silent check-credential-key')
  process.exit(1)
}

// What netlify/functions/_lib/credentialKeys.ts reads. tests/credentialKeys.test.ts
// holds the two together.
import { createHash, createHmac, randomBytes } from 'node:crypto'

const checksumOf = body => createHash('sha256').update(body).digest('hex').slice(0, 8)
const labelOf = (key, label) => createHmac('sha256', key).update(label).digest('hex').slice(0, 8)

/** `forTest`: for a test copy of the site, whose settings all start with "test-". */
export const newKey = ({ forTest = false } = {}) => {
  const body = `${forTest ? 'test-' : ''}rlkey_${randomBytes(32).toString('hex')}`
  return `${body}_${checksumOf(body)}`
}

/** Says which key it is, never the key. */
export const describeKey = text => {
  const key = text.trim()
  if (!key) return { ok: false, text: 'There is nothing to check: the clipboard is empty.' }
  const [, body, checksum] = /^((?:test-)?rlkey_[0-9a-f]{64})_([0-9a-f]{8})$/.exec(key) ?? []
  if (body && checksumOf(body) === checksum) {
    return { ok: true, text: `A whole key. The devices on it have the mark ${labelOf(key, 'riselight credential key mark v1')}.` }
  }
  if (/rlkey_/i.test(text)) return { ok: false, text: 'This key is damaged: something is missing, added or mistyped.' }
  const number = Number.parseInt(labelOf(text, 'riselight first credential key v1'), 16) & 0x7fffffff
  return {
    ok: true,
    text: `Not made by "npm run new-credential-key", or only a part of such a key. If it is the first key, its number is ${number}.` +
      (text === key ? '' : '\nIt starts or ends with a space or an empty line, which counts. Copy it again without, if that is not in Netlify too.')
  }
}

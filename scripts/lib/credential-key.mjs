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

/** Null unless the key was made above, and is whole. */
const markOf = key => {
  const [, body, checksum] = /^((?:test-)?rlkey_[0-9a-f]{64})_([0-9a-f]{8})$/.exec(key) ?? []
  return body && checksumOf(body) === checksum ? labelOf(key, 'riselight credential key mark v1') : null
}

/** What credentialHash() stores while this is the key, for the test copy's made-up devices. */
export const hashWith = (key, text) => {
  const mark = markOf(key.trim())
  const hash = createHmac('sha256', mark ? key.trim() : key).update(text).digest('hex')
  return mark ? `${mark}:${hash}` : hash
}

/** Says which key it is, never the key. */
export const describeKey = text => {
  const key = text.trim()
  if (!key) return { ok: false, text: 'There is nothing to check: the clipboard is empty.' }
  const mark = markOf(key)
  if (mark) return { ok: true, text: `A whole key. The devices on it have the mark ${mark}.` }
  if (/rlkey_/i.test(text)) return { ok: false, text: 'This key is damaged: something is missing, added or mistyped.' }
  const number = Number.parseInt(labelOf(text, 'riselight first credential key v1'), 16) & 0x7fffffff
  return {
    ok: true,
    text: `Not made by "npm run new-credential-key", or only a part of such a key. If it is the first key, its number is ${number}.` +
      (text === key ? '' : '\nIt starts or ends with a space or an empty line, which counts. Copy it again without, if that is not in Netlify too.')
  }
}

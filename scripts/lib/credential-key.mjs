// What netlify/functions/_lib/credentialKeys.ts reads. tests/credentialKeys.test.ts
// holds the two together.
import { createHash, createHmac, randomBytes } from 'node:crypto'

const checksumOf = body => createHash('sha256').update(body).digest('hex').slice(0, 8)
const labelOf = (key, label) => createHmac('sha256', key).update(label).digest('hex').slice(0, 8)

export const newKey = () => {
  const body = `rlkey_${randomBytes(32).toString('hex')}`
  return `${body}_${checksumOf(body)}`
}

/** Says which key it is, never the key. */
export const describeKey = text => {
  if (!text.trim()) return { ok: false, text: 'There is nothing to check.' }
  if (/rlkey_|_[0-9a-f]{40}|[0-9a-f]{40}_/i.test(text)) {
    const key = text.trim()
    const [, body, checksum] = /^(rlkey_[0-9a-f]{64})_([0-9a-f]{8})$/.exec(key) ?? []
    return body && checksumOf(body) === checksum
      ? { ok: true, text: `A whole key. The devices on it have the mark ${labelOf(key, 'riselight credential key mark v1')}.` }
      : { ok: false, text: 'This key is damaged: something is missing, added or mistyped.' }
  }
  const number = Number.parseInt(labelOf(text, 'riselight first credential key v1'), 16) & 0x7fffffff
  return {
    ok: true,
    text: `Not made by this script, so it can only be the first key. Its number is ${number}.` +
      (text === text.trim() ? '' : '\nIt starts or ends with a space or an empty line, which counts. Copy it again without, if that is not in Netlify too.')
  }
}

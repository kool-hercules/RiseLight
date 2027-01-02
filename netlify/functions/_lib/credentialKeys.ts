import { createHash, createHmac } from 'node:crypto'

// The key behind every device's link, and how it is replaced while everybody
// stays linked. The steps are in docs/KEYS.md.
//
//   CREDENTIAL_PEPPER            the key
//   CREDENTIAL_PEPPER_NEXT       another one that is accepted too
//   CREDENTIAL_PEPPER_USE_NEXT   while it is 1, the second is the one in use
//
// The database has only hashes of what devices hold, made with the key. Nobody
// but the device has the rest, so its hash can only be made anew when it calls:
// authenticate() (server.ts) does that in the statement it runs anyway.
//
// Each hash says which key made it. A new key comes from
// `npm run new-credential-key` and has a mark, which goes before its hashes:
// `mark:hash`. The one from before there were marks leaves its hashes bare, as
// they always were. There can be only one such key, and the database keeps its
// number (FIRST_KEY), so that a wrong one is told from an unknown device.

export interface CredentialKey {
  secret: string
  /** What its hashes start with. Null for the first key. */
  mark: string | null
}

/** What the script makes. The end is a checksum, so one that was mistyped or cut off is never used. */
const MARKED_KEY = /^(rlkey_[0-9a-f]{64})_([0-9a-f]{8})$/
/** Also without its beginning or its end. Nothing from openssl has such a line in it. */
const LOOKS_MARKED = /rlkey_|_[0-9a-f]{40}|[0-9a-f]{40}_/i

const markOf = (secret: string): string => createHmac('sha256', secret).update('riselight credential key mark v1').digest('hex').slice(0, 8)
/** Of the first key, to know it by: 31 bits, which fit a Postgres integer. */
export const numberOf = ({ secret }: CredentialKey): number =>
  Number.parseInt(createHmac('sha256', secret).update('riselight first credential key v1').digest('hex').slice(0, 8), 16) & 0x7fffffff

const said = new Set<string>()
/** Once for each copy of a function, and never with what is in the setting. */
const report = (problem: string): void => {
  if (said.has(problem)) return
  said.add(problem)
  console.error(`Credential key: ${problem}. See docs/KEYS.md`)
}

const read = (name: string): CredentialKey | null => {
  const value = process.env[name]
  if (!value?.trim()) return null
  // Exactly as it is, spaces too: that is how today's hashes were made.
  if (!LOOKS_MARKED.test(value)) return { secret: value, mark: null }
  const secret = value.trim()
  const [, body, checksum] = MARKED_KEY.exec(secret) ?? []
  if (body && createHash('sha256').update(body).digest('hex').startsWith(checksum)) return { secret, mark: markOf(secret) }
  report(`${name} is damaged, so it is not used`)
  return null
}

const usesNext = (): boolean => {
  const value = process.env.CREDENTIAL_PEPPER_USE_NEXT?.trim()
  if (value && !['0', '1'].includes(value)) report('CREDENTIAL_PEPPER_USE_NEXT must be 1 or 0, so it counts as 0')
  return value === '1'
}

/** Those that are accepted, the one in use first. A setting that can't be right is left out: the other may still let everybody in. */
export const credentialKeys = (): CredentialKey[] => {
  const key = read('CREDENTIAL_PEPPER')
  let next = read('CREDENTIAL_PEPPER_NEXT')
  if (next?.secret === key?.secret) next = null
  if (key && next && !key.mark && !next.mark) {
    report('CREDENTIAL_PEPPER_NEXT was not made with "npm run new-credential-key", so it is not used')
    next = null
  }
  if (!key && next) report('CREDENTIAL_PEPPER is missing or damaged, so only CREDENTIAL_PEPPER_NEXT is used')
  const held = (usesNext() ? [next, key] : [key, next]).filter(item => item !== null)
  if (!held.length) throw new Error('Missing CREDENTIAL_PEPPER')
  return held
}

/** For what is signed or named and not kept for long: it ends with a replacement, and is made again. */
export const keyInUse = (): string => credentialKeys()[0].secret

const hashWith = ({ secret, mark }: CredentialKey, text: string): string =>
  `${mark ? `${mark}:` : ''}${createHmac('sha256', secret).update(text).digest('hex')}`

/** To store. */
export const credentialHash = (text: string): string => hashWith(credentialKeys()[0], text)
/** To find it again: it may have been stored before the key was replaced. */
export const credentialHashes = (text: string): string[] => credentialKeys().map(key => hashWith(key, text))

/**
 * SQL: the number of the first key, once a device has proven it, in the one
 * table for odd counts. The time keeps it from being cleared with the others.
 */
export const FIRST_KEY = `(select hits from api_rate_limits where key = 'credential-key:first')`

/** SQL: the mark of the key that made `hash`, or null for the first key. */
export const markIn = (hash: string): string => `substring(${hash} from '^([0-9a-f]{8}):')`

export interface HeldKeys {
  /** The marks of those that have one. */
  marks: string[]
  /** The number of the first key, if it is among them. */
  first: number | null
  /** Whether that is the one in use. */
  firstInUse: boolean
}
export const heldKeys = (keys = credentialKeys()): HeldKeys => {
  const first = keys.find(({ mark }) => !mark)
  return { marks: keys.flatMap(({ mark }) => mark ?? []), first: first ? numberOf(first) : null, firstInUse: !keys[0].mark }
}

/** SQL: none of our keys made `hash`, so whoever it belongs to can't be at fault. Null, so no, while the first key has no number yet. */
export const madeWithAnother = (hash: string, marks: string, first: string): string =>
  `(case when ${markIn(hash)} is null then ${first}::int is null or ${first}::int <> ${FIRST_KEY} else ${markIn(hash)} <> all(${marks}::text[]) end)`

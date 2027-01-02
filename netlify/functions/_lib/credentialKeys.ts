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
// `mark:hash`. Any other text is a key too, as it always was, and leaves its
// hashes bare. The database keeps the number of the one that devices have proven
// (FIRST_KEY), so that a wrong one is told from an unknown device.

export interface CredentialKey {
  secret: string
  /** What its hashes start with. Null for a key that the script didn't make. */
  mark: string | null
  setting: 'CREDENTIAL_PEPPER' | 'CREDENTIAL_PEPPER_NEXT'
}

/** What the script makes. The end is a checksum. Those for a test copy say so at the start. */
const MADE_KEY = /^((?:test-)?rlkey_[0-9a-f]{64})_([0-9a-f]{8})$/

const markOf = (secret: string): string => createHmac('sha256', secret).update('riselight credential key mark v1').digest('hex').slice(0, 8)
/** Of a key without a mark, to know it by: 31 bits, which fit a Postgres integer. */
export const numberOf = ({ secret, mark }: CredentialKey): number | null =>
  mark ? null : Number.parseInt(createHmac('sha256', secret).update('riselight first credential key v1').digest('hex').slice(0, 8), 16) & 0x7fffffff

const read = (setting: CredentialKey['setting']): CredentialKey | null => {
  const value = process.env[setting]
  if (!value) return null
  const secret = value.trim()
  const [, body, checksum] = MADE_KEY.exec(secret) ?? []
  if (body && createHash('sha256').update(body).digest('hex').startsWith(checksum)) return { secret, mark: markOf(secret), setting }
  // Exactly as it is, spaces too: that is how today's hashes were made.
  return { secret: value, mark: null, setting }
}

/** Surely not what was meant. It counts all the same, but nothing new is made with it if there is another. */
const isSpoiled = ({ secret, mark }: CredentialKey): boolean => !mark && (!secret.trim() || /rlkey_/i.test(secret))

/**
 * The keys that are accepted, the one in use first, and what is odd about the
 * settings. No text is ever refused as a key: whatever let devices in before
 * there were marks still does. But devices only move to one the script made,
 * so that a mistake in CREDENTIAL_PEPPER_NEXT moves nobody.
 */
export const readKeys = (): { keys: CredentialKey[]; problems: string[] } => {
  const problems: string[] = []
  const key = read('CREDENTIAL_PEPPER')
  let next = read('CREDENTIAL_PEPPER_NEXT')
  if (!next?.secret.trim() || next.secret === key?.secret) next = null
  for (const item of [key, next]) if (item && isSpoiled(item)) problems.push(`${item.setting} is damaged`)
  if (key && next && !next.mark) problems.push('CREDENTIAL_PEPPER_NEXT was not made with "npm run new-credential-key", so it lets devices in but is not used for anything new')
  if (!key && next) problems.push('CREDENTIAL_PEPPER is missing, so only CREDENTIAL_PEPPER_NEXT is used')
  const use = process.env.CREDENTIAL_PEPPER_USE_NEXT?.trim()
  if (use && use !== '1') problems.push('CREDENTIAL_PEPPER_USE_NEXT is not 1, so it does nothing')
  if (use === '1' && !next?.mark) problems.push('CREDENTIAL_PEPPER_USE_NEXT is 1, but CREDENTIAL_PEPPER_NEXT has no new key, so it does nothing')
  const nextFirst = next && key && (isSpoiled(key) ? !isSpoiled(next) : use === '1' && next.mark)
  return { keys: (nextFirst ? [next, key] : [key, next]).filter(item => item !== null), problems }
}

const said = new Set<string>()
export const credentialKeys = (): CredentialKey[] => {
  const { keys, problems } = readKeys()
  // Once for each copy of a function, and never with what is in the setting.
  for (const problem of problems) {
    if (!said.has(problem)) console.error(`Credential key: ${problem}. See docs/KEYS.md`)
    said.add(problem)
  }
  if (!keys.length) throw new Error('Missing CREDENTIAL_PEPPER')
  return keys
}

/** For what is signed or named and not kept for long: it ends with a replacement, and is made again. */
export const keyInUse = (): string => credentialKeys()[0].secret

const macWith = (secret: string, text: string): string => createHmac('sha256', secret).update(text).digest('hex')
const hashWith = ({ secret, mark }: CredentialKey, text: string): string => `${mark ? `${mark}:` : ''}${macWith(secret, text)}`

/** To store. */
export const credentialHash = (text: string): string => hashWith(credentialKeys()[0], text)
/** To find it again: it may have been stored before the key was replaced. */
export const credentialHashes = (text: string): string[] => credentialKeys().map(key => hashWith(key, text))
/** To send to others, who may allow only letters and digits: never with a mark. */
export const credentialMac = (text: string): string => macWith(keyInUse(), text)

/**
 * SQL: the number of the first key, once a device has proven it, in the one
 * table for odd counts. The time keeps it from being cleared with the others.
 */
export const FIRST_KEY = `(select hits from api_rate_limits where key = 'credential-key:first')`

/** SQL: the mark of the key that made `hash`, or null for the first key. */
export const markIn = (hash: string): string => `substring(${hash} from '^([0-9a-f]{8}):')`

/**
 * SQL: none of our keys made `hash`, so whoever it belongs to can't be at fault.
 * `marks` and `numbers` are those of our keys, with null for what one hasn't.
 * Null, so no, while the first key isn't known and we hold one that may be it.
 */
export const madeWithAnother = (hash: string, marks: string, numbers: string): string =>
  `(case when ${markIn(hash)} is null then ${FIRST_KEY} <> all(array_remove(${numbers}::int[], null))
         else ${markIn(hash)} <> all(array_remove(${marks}::text[], null)) end)`

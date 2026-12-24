// What the site, the nursery iPad and the connection service
// (services/connection) say to each other, and how our server proves it said
// it. Shared by all three, so it uses only what browsers, Node 20 and Workers
// have in common.
//
// A signed statement is `<payload>.<signature>`, both base64url: JSON signed
// with ECDSA P-256. Our server holds the private key. The service holds only
// the public one, so breaking into it lets nobody mint tickets.

/** Opens one socket for one device, and nothing else: not a permission to stream. */
export interface Ticket {
  aud: 'device'
  kind: 'nursery'
  nursery: string
  device: string
  /** Milliseconds, read before the device's access was checked (see access-changed). */
  at: number
  exp: number
}

/** A call from our server to the service. */
export interface ServerCall {
  aud: 'server'
  method: string
  path: string
  at: number
  exp: number
}

/** Lets a sleeping iPad ask for a check without waking the database. */
export interface CheckPass {
  aud: 'check'
  household: string
  nursery: string
  at: number
  exp: number
}

export type Statement = Ticket | ServerCall | CheckPass

export const TICKET_LIFETIME_MS = 2 * 60_000
export const SERVER_CALL_LIFETIME_MS = 60_000
/** Longer than a socket may stay open, so a pass never runs out first. */
export const CHECK_PASS_LIFETIME_MS = 13 * 60 * 60_000

/** Browsers can't set headers on a WebSocket and URLs end up in logs, so the ticket travels as a second subprotocol. */
export const SOCKET_PROTOCOL = 'riselight.v1'
export const TICKET_PROTOCOL_PREFIX = 'ticket.'

/** Plain text, answered without waking the object. */
export const PING = 'ping'
export const PONG = 'pong'

/** A device that has not been heard from for this long is not there. */
export const FRESH_MS = 45_000

/** Why the service closed a socket. */
export const CLOSE = {
  /** This nursery connected again. */
  replaced: 4001,
  /** Open for as long as a socket may be: ask for a new ticket. */
  renew: 4002,
  /** Someone's access changed: ask for a new ticket. */
  accessChanged: 4003,
  tooManyMessages: 4008,
  tooLarge: 1009
} as const

export type NurseryMessage =
  /** "Nobody is watching; may I leave LiveKit?" */
  | { type: 'sleep' }
  /** "I am in the LiveKit room." Names the wake it answers, if any. */
  | { type: 'awake'; wakeId?: string }

export type ServiceMessage =
  /** Always first. `wakeId` is a wake that nobody has answered yet. */
  | { type: 'welcome'; wakeId?: string }
  | { type: 'sleep-ok' }
  | { type: 'wake'; wakeId: string }
  /** Our server reached this device through the service, the way a wake would. */
  | { type: 'checked'; wakeId?: string }

/** GET /v1/nurseries/:id */
export interface NurseryStatus {
  /** The iPad heard from in the last FRESH_MS; null if none. Its ID, so a replaced iPad never passes for the new one. */
  connectedDevice: string | null
  asleep: boolean
}

const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const
const SIGNATURE = { name: 'ECDSA', hash: 'SHA-256' } as const

const encode = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const decode = (text: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** The private key as `scripts/keys.mjs` prints it: PKCS #8, base64url. */
export const importSigningKey = (text: string): Promise<CryptoKey> =>
  crypto.subtle.importKey('pkcs8', decode(text.trim()), ALGORITHM, true, ['sign'])

/** The public key as `scripts/keys.mjs` prints it: the raw point, base64url. */
export const importPublicKey = (text: string): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', decode(text.trim()), ALGORITHM, true, ['verify'])

/** The public half of a signing key, for checking our own statements. */
export const publicKeyOf = async (signingKey: CryptoKey): Promise<CryptoKey> => {
  const { x, y } = await crypto.subtle.exportKey('jwk', signingKey) as { x?: string; y?: string }
  return crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x, y }, ALGORITHM, true, ['verify'])
}

export const signStatement = async (key: CryptoKey, statement: Statement): Promise<string> => {
  const payload = encode(new TextEncoder().encode(JSON.stringify(statement)))
  const signature = await crypto.subtle.sign(SIGNATURE, key, new TextEncoder().encode(payload))
  return `${payload}.${encode(new Uint8Array(signature))}`
}

/** The statement, if our server signed it for this purpose and it still holds; otherwise null. */
export const readStatement = async <Audience extends Statement['aud']>(
  key: CryptoKey, text: string, aud: Audience, now = Date.now()
): Promise<Extract<Statement, { aud: Audience }> | null> => {
  const [payload, signature, ...rest] = text.split('.')
  if (!payload || !signature || rest.length) return null
  try {
    if (!await crypto.subtle.verify(SIGNATURE, key, decode(signature), new TextEncoder().encode(payload))) return null
    const statement = JSON.parse(new TextDecoder().decode(decode(payload))) as Statement
    if (statement.aud !== aud || !Number.isFinite(statement.at) || !(statement.exp > now)) return null
    return statement as Extract<Statement, { aud: Audience }>
  } catch {
    return null
  }
}

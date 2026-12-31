// What the site, a nursery iPad, its phones and the connection service
// (services/connection) say to each other, and how our server proves it said
// it. Shared by all of them, so it uses only what browsers, Node 20 and Workers
// have in common.
//
// A signed statement is `<payload>.<signature>`, both base64url: JSON signed
// with ECDSA P-256. Our server holds the private key. The service holds only
// the public one, so breaking into it lets nobody mint tickets.

interface TicketClaims {
  aud: 'device'
  nursery: string
  device: string
  /** Milliseconds, read before the device's access was checked (see access-changed). */
  at: number
  exp: number
}

export interface NurseryTicket extends TicketClaims { kind: 'nursery' }

export interface PhoneTicket extends TicketClaims {
  kind: 'member'
  /** As in media-token: one phone may be connected once for each. */
  purpose: 'audio' | 'video'
  /** When a sitter's access ends. */
  until?: number
}

/** Opens one socket for one device, and nothing else: not a permission to stream. */
export type Ticket = NurseryTicket | PhoneTicket

/**
 * Our server's word, for the other end of a direct stream: the device with this
 * certificate may watch this nursery, or is this nursery. Each end checks the
 * other's itself. The service only turns away what can't be right.
 */
export interface Grant {
  aud: 'stream'
  kind: 'nursery' | 'member'
  nursery: string
  device: string
  /** The one connection a phone's grant is for, if it is for one. */
  session?: string
  /** SHA-256 of the certificate, as in a session description: `AB:CD:...`. */
  fingerprint: string
  at: number
  exp: number
}

/** A call from our server to the service. */
export interface ServerCall {
  aud: 'server'
  method: string
  path: string
  /** For `check`: the iPad that asked. */
  device?: string
  /** For `access`: every device, the iPad included, that may use this nursery. */
  devices?: string[]
  at: number
  exp: number
}

/** Lets a sleeping iPad ask for a check without waking the database. */
export interface CheckPass {
  aud: 'check'
  household: string
  nursery: string
  device: string
  at: number
  exp: number
}

export type Statement = Ticket | ServerCall | CheckPass | Grant

export const TICKET_LIFETIME_MS = 2 * 60_000
export const SERVER_CALL_LIFETIME_MS = 60_000
/** Longer than a socket may stay open, so a pass never runs out first. */
export const CHECK_PASS_LIFETIME_MS = 13 * 60 * 60_000
/** At most: a sitter's ends with their access. */
export const GRANT_LIFETIME_MS = 12 * 60 * 60_000
/** Clocks differ a little. Anything dated further ahead would outlive an access change it should not. */
export const CLOCK_DIFFERENCE_MS = 60_000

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
  /** This device connected again, or another iPad took over this nursery. */
  replaced: 4001,
  /** Open for as long as a socket may be: ask for a new ticket. */
  renew: 4002,
  /** Someone's access changed, or a sitter's ended: ask for a new ticket. */
  accessChanged: 4003,
  tooManyMessages: 4008,
  tooLarge: 1009
} as const

/** `grant`: not allowed. `full`: enough phones already. `off`: monitoring is off. `camera`: it would not open. */
export const REFUSALS = ['grant', 'full', 'off', 'camera'] as const
export type Refusal = typeof REFUSALS[number]

export type NurseryMessage =
  /**
   * "Nobody is watching; may I leave LiveKit?" `capture`: what is wrong with its camera or
   * microphone (CaptureReport), if anything. Said again, while away, whenever that changes.
   */
  | { type: 'sleep'; capture?: string }
  /** "I am in the LiveKit room." Names the wake it answers, if any. */
  | { type: 'awake'; wakeId?: string }
  /** Whether this iPad can stream directly now. Said after each `welcome` and at each change. */
  | { type: 'direct'; ready: boolean }
  /** To the phone that offered this session, whichever that is. `grant` vouches for the iPad. */
  | { type: 'answer'; session: string; sdp: string; grant: string }
  | { type: 'refused'; session: string; reason: Refusal }
  | { type: 'bye'; session: string }

export type PhoneMessage =
  /** Repeated until answered, and after connecting again. `session` is a UUID the phone makes up. */
  | { type: 'offer'; session: string; sdp: string; grant: string }
  | { type: 'bye'; session: string }
  /** Direct streaming failed: call the iPad to LiveKit. */
  | { type: 'need-livekit' }

/** What an iPad hears. */
export type ServiceMessage =
  /** Always first. `wakeId` is a wake that nobody has answered yet. */
  | { type: 'welcome'; wakeId?: string }
  /** Repeats `capture`, which proves that phones will be told. A service from before it doesn't. */
  | { type: 'sleep-ok'; capture?: string }
  | { type: 'wake'; wakeId: string }
  /** Our server reached this device through the service, the way a wake would. */
  | { type: 'checked'; wakeId?: string }
  /** From a phone. `from` is its device ID, taken from its ticket. */
  | { type: 'offer'; from: string; session: string; sdp: string; grant: string }
  | { type: 'bye'; from: string; session: string }

/** What a phone hears. */
export type PhoneServiceMessage =
  /** Always first. */
  | { type: 'welcome' }
  /**
   * Whether the iPad is connected here, and can stream directly. Only a hint:
   * an iPad that lost power says nothing. An alarm must go by sound that arrives.
   */
  | { type: 'presence'; nursery: boolean; direct: boolean }
  | { type: 'answer'; session: string; sdp: string; grant: string }
  /** From the iPad, or `grant` from the service itself. */
  | { type: 'refused'; session: string; reason: Refusal }
  | { type: 'bye'; session: string }
  /** What came of calling the iPad to LiveKit. The phone joins either way, without waiting for these. */
  | { type: 'nursery-awake' }
  | { type: 'nursery-unreachable' }

/** GET /v1/nurseries/:id */
export interface NurseryStatus {
  /** The iPad heard from in the last FRESH_MS; null if none. Its ID, so a replaced iPad never passes for the new one. */
  connectedDevice: string | null
  asleep: boolean
  /** Asleep, and what it said is wrong with its camera or microphone. Absent if nothing is. */
  capture?: string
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

/** A public key in the form importPublicKey reads. */
export const exportPublicKey = async (key: CryptoKey): Promise<string> =>
  encode(new Uint8Array(await crypto.subtle.exportKey('raw', key) as ArrayBuffer))

export const signStatement = async (key: CryptoKey, statement: Statement): Promise<string> => {
  const payload = encode(new TextEncoder().encode(JSON.stringify(statement)))
  const signature = await crypto.subtle.sign(SIGNATURE, key, new TextEncoder().encode(payload))
  return `${payload}.${encode(new Uint8Array(signature))}`
}

/**
 * The statement, if our server signed it for this purpose and it still holds;
 * otherwise null. Any one of the keys will do: there are two while they are
 * being changed. For the clocks of servers: a tablet's may be wrong.
 */
export const readStatement = async <Audience extends Statement['aud']>(
  keys: CryptoKey | CryptoKey[], text: string, aud: Audience, now = Date.now()
): Promise<Extract<Statement, { aud: Audience }> | null> => {
  const [payload, signature, ...rest] = text.split('.')
  if (!payload || !signature || rest.length) return null
  try {
    const [signed, content] = [decode(signature), new TextEncoder().encode(payload)]
    const checks = await Promise.all([keys].flat().map(key => crypto.subtle.verify(SIGNATURE, key, signed, content)))
    if (!checks.includes(true)) return null
    const statement = JSON.parse(new TextDecoder().decode(decode(payload))) as Statement
    if (statement.aud !== aud || !Number.isFinite(statement.at) || !(statement.exp > now)) return null
    if (statement.at > now + CLOCK_DIFFERENCE_MS) return null
    return statement as Extract<Statement, { aud: Audience }>
  } catch {
    return null
  }
}

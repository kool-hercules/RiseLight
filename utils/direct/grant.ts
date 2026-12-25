// A grant is our server's signed word about one device and one certificate:
// this phone may watch this nursery, or this iPad is this nursery, until a set
// time. Each side checks the other's by itself, so whoever carries the messages
// can't put themselves in the middle, and an end time holds without internet.
//
// `<payload>.<signature>`, both base64url: JSON signed with ECDSA P-256, the
// form every statement of ours has (utils/connectionProtocol.ts).

export interface Grant {
  aud: 'stream'
  kind: 'member' | 'nursery'
  nursery: string
  device: string
  /** The one connection a phone's grant is for, if it is for one. */
  session?: string
  /** SHA-256 of the certificate the device connects with. */
  fingerprint: string
  /** Our server's clock when it was signed, and when it ends. */
  at: number
  exp: number
}

export const GRANT_LIFETIME_MS = 12 * 60 * 60_000

const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const
const SIGNATURE = { name: 'ECDSA', hash: 'SHA-256' } as const

const decode = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), character => character.charCodeAt(0))

/** The certificate a description is for. Two different ones could hide one nobody approved. */
export const fingerprintOf = (sdp: string): string | null => {
  const all = sdp.split(/\r?\n/).filter(line => /^a=fingerprint:/i.test(line))
  const found = new Set(all.map(line => /^a=fingerprint:sha-256 ([0-9A-F]{2}(?::[0-9A-F]{2}){31})$/i.exec(line)?.[1]?.toUpperCase()))
  const [only] = found
  return found.size === 1 && only ? only : null
}

/**
 * Our server's time, whatever this device's clock says. Whichever clock has
 * moved more counts, so neither setting the clock back nor a timer that pauses
 * in sleep makes a grant last longer.
 */
export const serverClock = (at: number): (() => number) => {
  const [wall, steady] = [Date.now(), performance.now()]
  return () => at + Math.max(Date.now() - wall, performance.now() - steady)
}

export interface GrantCheck {
  /** Our server's public key: the raw point, base64url. */
  publicKey: string
  kind: Grant['kind']
  nursery: string
  now: number
  /** The sender, where the connection service named them. */
  device?: string
  /** The connection it is used for. */
  session?: string
  /** The description it came with; left out for a renewal, which must match `fingerprint`. */
  sdp?: string
  fingerprint?: string
}

/** The grant, if everything about it holds; otherwise null. */
export const checkGrant = async (text: unknown, check: GrantCheck): Promise<Grant | null> => {
  if (typeof text !== 'string') return null
  const [payload, signature, ...rest] = text.split('.')
  if (!payload || !signature || rest.length) return null
  try {
    const key = await crypto.subtle.importKey('raw', decode(check.publicKey), ALGORITHM, false, ['verify'])
    if (!await crypto.subtle.verify(SIGNATURE, key, decode(signature), new TextEncoder().encode(payload))) return null
    const grant = JSON.parse(new TextDecoder().decode(decode(payload))) as Grant
    const fingerprint = check.sdp === undefined ? check.fingerprint : fingerprintOf(check.sdp)
    const holds = grant.aud === 'stream' && grant.kind === check.kind && grant.nursery === check.nursery &&
      (check.device === undefined || grant.device === check.device) &&
      (grant.session === undefined || grant.session === check.session) &&
      Boolean(fingerprint) && grant.fingerprint === fingerprint &&
      Number.isFinite(grant.at) && grant.exp > check.now && grant.exp - grant.at <= GRANT_LIFETIME_MS
    return holds ? grant : null
  } catch {
    return null
  }
}

/** This page's certificate and what our server said about it. */
export interface Identity {
  certificate: RTCCertificate
  fingerprint: string
  grant: string
  publicKey: string
  /** Our server's time now. */
  now: () => number
}

/** After a grant was turned down: the wait before asking for the third, fourth, and so on. The second comes at once. */
const FIRST_NEW_GRANT_MS = 10_000
const LONGEST_NEW_GRANT_MS = 5 * 60_000

interface Granted { grant: string; publicKey: string }
export type AskForGrant = (fingerprint: string) => Promise<Granted>

/** What asking fails with where direct streaming is switched off for this family. */
export const DIRECT_OFF = 409
export const directIsOff = (): Error => Object.assign(new Error('Direct streaming is off'), { status: DIRECT_OFF })
export const isDirectOff = (cause: unknown): boolean => (cause as { status?: unknown } | null)?.status === DIRECT_OFF

/**
 * One certificate for as long as the page is open. Its grant, good for 12
 * hours, is asked for again once it is `freshFor` old; if that fails, one that still holds is used.
 * After `outdated()` the old one is never used again, and get() fails until
 * there is a new one.
 */
export const createIdentity = (ask: AskForGrant, freshFor = 4 * 60 * 60_000) => {
  let certificate: Promise<{ certificate: RTCCertificate; fingerprint: string }> | null = null
  let known: (Identity & { at: number; until: number }) | null = null
  let asking: Promise<Identity> | null = null
  /** Grants asked for before this no longer count. */
  let since = 0
  let outdatedBefore = 0
  let turnedDown = 0
  let mayAskAt = 0

  const create = async () => {
    const made = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' } as EcKeyGenParams)
    // Not every browser has getFingerprints(); every description has it.
    const probe = new RTCPeerConnection({ certificates: [made] })
    try {
      probe.createDataChannel('probe')
      const fingerprint = fingerprintOf((await probe.createOffer()).sdp ?? '')
      if (!fingerprint) throw new Error('This browser gave no certificate fingerprint')
      return { certificate: made, fingerprint }
    } finally {
      probe.close()
    }
  }

  const ownCertificate = () => {
    certificate ??= create()
    certificate.catch(() => { certificate = null })
    return certificate
  }
  const renew = async (request: AskForGrant): Promise<Identity> => {
    const asked = ++since
    const own = await ownCertificate()
    const { grant, publicKey } = await request(own.fingerprint)
    const { at, exp } = JSON.parse(new TextDecoder().decode(decode(grant.split('.')[0] ?? ''))) as Grant
    // Our server may have signed it just before access changed.
    if (asked <= outdatedBefore) throw new Error('This grant was outdated before it came')
    known = { ...own, grant, publicKey, now: serverClock(at), at, until: exp }
    return known
  }

  const startAsking = (request: AskForGrant): Promise<Identity> => {
    const mine = asking = renew(request).finally(() => { if (asking === mine) asking = null })
    return mine
  }

  return {
    get: async (): Promise<Identity> => {
      const now = known?.now() ?? 0
      if (known && now - known.at < freshFor && now < known.until) return known
      if (!asking) {
        if (!known && performance.now() < mayAskAt) throw new Error('Too soon to ask for another grant')
        startAsking(ask)
      }
      return (asking as Promise<Identity>).catch(cause => {
        const refused = [401, 403, 404, 409, 410].includes((cause as { status?: number }).status ?? 0)
        if (known && !refused && known.now() < known.until) return known
        throw cause
      })
    },
    /**
     * Another request to our server that can bring a grant along, which saves
     * asking for one. get() waits for it. Its own answer or failure is returned.
     */
    with: <Answer extends object>(request: (fingerprint?: string) => Promise<Answer>): Promise<Answer> => {
      let answer: Promise<Answer> | null = null
      startAsking(async fingerprint => {
        const given: Partial<Granted> & { enabled?: boolean } = await (answer = request(fingerprint))
        if (given.enabled === false) throw directIsOff()
        return given.grant && given.publicKey ? { grant: given.grant, publicKey: given.publicKey } : ask(fingerprint)
      }).catch(() => undefined)
      return ownCertificate().then(() => undefined, () => undefined).then(() => answer ?? request())
    },
    /**
     * Someone's access changed, or the grant was turned down: the service takes
     * no older ones. A phone that is turned down every time asks less and less.
     */
    outdated: (): void => {
      // Several signs of one change come together; they cost one new grant.
      if (!known && !asking) return
      known = null
      asking = null
      outdatedBefore = since
      mayAskAt = turnedDown ? performance.now() + Math.min(LONGEST_NEW_GRANT_MS, FIRST_NEW_GRANT_MS * 3 ** (turnedDown - 1)) : 0
      turnedDown++
    },
    /** It was accepted. */
    accepted: (): void => { turnedDown = 0 }
  }
}

// What Google and Apple need, and what they answer. Everything a sign-in needs
// again when the browser comes back is made from its `state` and our own
// secret, so the database keeps only hashes. Nothing here logs an answer, a
// token or an address.
import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT } from 'jose'
import { credentialMac } from './credentialKeys'
import { credentialHash } from './server'
import type { SignInProvider } from '../../../types/monitor'

interface Provider {
  issuer: string | string[]
  authorizeUrl: string
  tokenUrl: string
  keys: ReturnType<typeof createRemoteJWKSet>
  /** Beyond what both want. */
  authorizeParams: Record<string, string>
  /** Only Google documents PKCE. */
  pkce: boolean
  /** Null unless every one of its settings exists. */
  client: () => { id: string; secret: () => Promise<string> } | null
}

/** One request to a provider. Netlify gives a function ten seconds or more. */
const PROVIDER_LIMIT_MS = 4_000

/** However it was pasted: with its line breaks, with "\n" for them, or in one line. */
const applePrivateKey = (pasted: string) => {
  const body = pasted.replace(/\\n/g, '\n').replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')
  return importPKCS8(`-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g)?.join('\n')}\n-----END PRIVATE KEY-----`, 'ES256')
}

const PROVIDERS: Record<SignInProvider, Provider> = {
  google: {
    // Its documentation names both.
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    keys: createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), { timeoutDuration: PROVIDER_LIMIT_MS }),
    // Google's documentation demands `profile` or `email` besides `openid`. The
    // first may bring a name and a picture, which nothing here reads or keeps.
    authorizeParams: { scope: 'openid profile', prompt: 'select_account' },
    pkce: true,
    client: () => {
      const { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret } = process.env
      return id && secret ? { id, secret: async () => secret } : null
    }
  },
  apple: {
    issuer: 'https://appleid.apple.com',
    authorizeUrl: 'https://appleid.apple.com/auth/authorize',
    tokenUrl: 'https://appleid.apple.com/auth/token',
    keys: createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'), { timeoutDuration: PROVIDER_LIMIT_MS }),
    // Without a scope Apple shares no name or address, and may answer in the URL.
    authorizeParams: { response_mode: 'query' },
    pkce: false,
    client: () => {
      const { APPLE_SERVICES_ID: id, APPLE_TEAM_ID: team, APPLE_KEY_ID: keyId, APPLE_PRIVATE_KEY: key } = process.env
      return id && team && keyId && key
        ? {
            id,
            secret: async () => new SignJWT()
              .setProtectedHeader({ alg: 'ES256', kid: keyId })
              .setIssuer(team).setSubject(id).setAudience('https://appleid.apple.com')
              .setIssuedAt().setExpirationTime('5m')
              .sign(await applePrivateKey(key))
          }
        : null
    }
  }
}

export const isProvider = (value: unknown): value is SignInProvider => value === 'google' || value === 'apple'

/** The address the providers know this site by. */
export const siteOrigin = (): string | null => {
  try {
    return new URL(process.env.URL ?? '').origin
  } catch {
    return null
  }
}

/** Those that are set up. None on a deploy preview: they'd send people back to the real site. */
export const providersFor = (request: Request): SignInProvider[] =>
  new URL(request.url).origin === siteOrigin()
    ? (Object.keys(PROVIDERS) as SignInProvider[]).filter(name => PROVIDERS[name].client())
    : []

export const stateHash = (state: string): string => credentialHash(`sign-in-state:${state}`)
export const completionHash = (completion: string): string => credentialHash(`sign-in-completion:${completion}`)
// Sent to the provider, which allows few characters (RFC 7636, 4.1).
const verifierFor = (state: string): string => credentialMac(`sign-in-verifier:${state}`)
const nonceFor = (state: string): string => credentialMac(`sign-in-nonce:${state}`)

const callbackUrl = (provider: SignInProvider): string => `${siteOrigin()}/sign-in/callback/${provider}`

const sha256 = async (text: string): Promise<string> =>
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('base64url')

/** Where the browser goes to sign in. */
export const authorizeUrl = async (name: SignInProvider, state: string): Promise<string> => {
  const provider = PROVIDERS[name]
  const url = new URL(provider.authorizeUrl)
  url.search = new URLSearchParams({
    client_id: provider.client()!.id,
    redirect_uri: callbackUrl(name),
    response_type: 'code',
    state,
    nonce: nonceFor(state),
    ...provider.authorizeParams,
    ...(provider.pkce && { code_challenge: await sha256(verifierFor(state)), code_challenge_method: 'S256' })
  }).toString()
  return url.href
}

/** The provider's own ID for whoever signed in. Throws unless its signed word is for us and for this very sign-in. */
export const provenSubject = async (name: SignInProvider, state: string, code: string): Promise<string> => {
  const provider = PROVIDERS[name]
  const client = provider.client()!
  const response = await fetch(provider.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: callbackUrl(name),
      client_id: client.id,
      client_secret: await client.secret(),
      ...(provider.pkce && { code_verifier: verifierFor(state) })
    }).toString(),
    signal: AbortSignal.timeout(PROVIDER_LIMIT_MS)
  })
  // Not its body, which may repeat what we sent.
  if (!response.ok) throw new Error(`Token request answered ${response.status}`)
  const { id_token: idToken } = await response.json() as { id_token?: unknown }
  if (typeof idToken !== 'string') throw new Error('No ID token')
  const { payload } = await jwtVerify(idToken, provider.keys, {
    issuer: provider.issuer,
    audience: client.id,
    algorithms: ['RS256'],
    requiredClaims: ['sub', 'exp', 'iat'],
    clockTolerance: 60
  })
  if (payload.nonce !== nonceFor(state)) throw new Error('Wrong nonce')
  if (!payload.sub || payload.sub.length > 255) throw new Error('No usable user ID')
  return payload.sub
}

/**
 * Goes before a statement that disconnects somebody's account, whose first
 * parameter is the acting device: sign-ins they never finished hold the
 * provider's user ID too. One statement, so both happen or neither, and it
 * still sees the account the function is about to disconnect. An account another
 * family uses stays, and so do these; they run out by themselves. The acting
 * device's own is kept while it takes the account from another entry, because
 * it connects with that same sign-in next.
 */
export const forgettingSignInsOf = (memberId: string): string => `with forgotten as (
  delete from account_sign_ins s using members m, account_identities i
   where m.id = ${memberId} and i.account_id = m.account_id and s.provider = i.provider and s.subject = i.subject
     and not exists (select 1 from members other where other.account_id = m.account_id and other.id <> m.id)
     and (s.connecting_device_id is distinct from $1::uuid or m.id = (select member_id from devices where id = $1::uuid))
)`

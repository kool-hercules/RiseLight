import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { GRANT_LIFETIME_MS, type Grant } from '../../utils/connectionProtocol'

/** A grant as our server signs it (streamGrant in netlify/functions/_lib/connection.ts), without waiting. */
export const signGrant = (
  signingKey: string,
  { accessEndsAt, ...claims }: Pick<Grant, 'kind' | 'nursery' | 'device' | 'fingerprint' | 'at'> & { accessEndsAt: string | null }
): { grant: string; publicKey: string } => {
  const key = createPrivateKey({ key: Buffer.from(signingKey, 'base64url'), format: 'der', type: 'pkcs8' })
  const exp = Math.min(claims.at + GRANT_LIFETIME_MS, accessEndsAt ? new Date(accessEndsAt).getTime() : Infinity)
  const payload = Buffer.from(JSON.stringify({ aud: 'stream', ...claims, exp } satisfies Grant)).toString('base64url')
  const signature = sign('sha256', Buffer.from(payload), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  const { x = '', y = '' } = createPublicKey(key).export({ format: 'jwk' })
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url')
  return { grant: `${payload}.${signature}`, publicKey }
}

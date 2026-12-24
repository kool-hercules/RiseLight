import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { GRANT_LIFETIME_MS, type Grant } from '../../../utils/direct/grant'

// Direct streaming on the home Wi-Fi (utils/direct). Our server's only part is
// to sign who may watch whom; it never sees or carries any of it. Off unless
// the signing key is set and the family is listed in DIRECT_HOUSEHOLDS.

/** The signing key, if direct streaming is on for this family. */
export const directSigningKey = (householdId: string): string | null => {
  const { CONNECTION_SIGNING_KEY: key, DIRECT_HOUSEHOLDS: households } = process.env
  if (!key || !households) return null
  return households.toLowerCase().split(/[\s,]+/).includes(householdId.toLowerCase()) ? key : null
}

/**
 * Signs one grant. `at` is when the request arrived, before the device's access
 * was checked. It ends after 12 hours, or sooner with a sitter's own access.
 */
export const signGrant = (
  signingKey: string,
  { accessEndsAt, ...claims }: Pick<Grant, 'kind' | 'nursery' | 'device' | 'fingerprint' | 'at'> & { accessEndsAt: string | null }
): { grant: string; publicKey: string } => {
  const key = createPrivateKey({ key: Buffer.from(signingKey, 'base64url'), format: 'der', type: 'pkcs8' })
  const exp = Math.min(claims.at + GRANT_LIFETIME_MS, accessEndsAt ? new Date(accessEndsAt).getTime() : Infinity)
  const payload = Buffer.from(JSON.stringify({ aud: 'stream', ...claims, exp } satisfies Grant)).toString('base64url')
  const signature = sign('sha256', Buffer.from(payload), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  const { x = '', y = '' } = createPublicKey(key).export({ format: 'jwk' })
  // The raw point, as browsers import it.
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url')
  return { grant: `${payload}.${signature}`, publicKey }
}

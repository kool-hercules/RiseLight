// A grant is the server's signed word that one phone may open a direct stream
// to one nursery until a set time. The iPad checks it by itself, so it also
// holds with the internet down. ECDSA P-256: every WebKit we support has it.

const algorithm = { name: 'ECDSA', namedCurve: 'P-256' }
const signing = { name: 'ECDSA', hash: 'SHA-256' }
const text = new TextEncoder()

const toBase64Url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fromBase64Url = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

export const createSigner = async () => {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])
  return {
    publicKey: await crypto.subtle.exportKey('jwk', publicKey),
    sign: async claims => {
      const body = toBase64Url(text.encode(JSON.stringify(claims)))
      return `${body}.${toBase64Url(await crypto.subtle.sign(signing, privateKey, text.encode(body)))}`
    }
  }
}

export const fingerprintOf = sdp => {
  const found = new Set([...sdp.matchAll(/^a=fingerprint:sha-256 ([0-9A-F:]+)\r?$/gim)].map(match => match[1].toUpperCase()))
  // Two different ones could hide a certificate nobody approved.
  if (found.size !== 1) throw new Error('expected one certificate fingerprint')
  return [...found][0]
}

/** Returns the claims, or throws saying why this phone may not connect. */
export const checkGrant = async (grant, { publicKey, nurseryId, deviceId, sdp, now = Date.now() }) => {
  const [body, signature] = String(grant).split('.')
  const key = await crypto.subtle.importKey('jwk', publicKey, algorithm, false, ['verify'])
  const valid = body && signature && await crypto.subtle.verify(signing, key, fromBase64Url(signature), text.encode(body)).catch(() => false)
  if (!valid) throw new Error('bad signature')
  const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(body)))
  if (claims.nurseryId !== nurseryId) throw new Error('grant is for another nursery')
  if (claims.deviceId !== deviceId) throw new Error('grant is for another phone')
  if (!(claims.expiresAt > now)) throw new Error('grant has expired')
  if (sdp !== undefined && fingerprintOf(sdp) !== claims.fingerprint) throw new Error('grant is for another certificate')
  return claims
}

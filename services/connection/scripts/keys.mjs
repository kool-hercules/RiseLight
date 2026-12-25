// Makes the one key pair the connection service needs. Run directly, it prints
// both halves and writes nothing to disk; send-keys.mjs delivers them unseen.
import { generateKeyPairSync } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const makeKeys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  return {
    // The formats utils/connectionProtocol.ts reads.
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'),
    signingKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { publicKey, signingKey } = makeKeys()
  console.log(`CONNECTION_PUBLIC_KEY (the connection service, not secret):
${publicKey}

CONNECTION_SIGNING_KEY (Netlify only, secret):
${signingKey}`)
}

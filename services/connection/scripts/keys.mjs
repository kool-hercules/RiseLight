// Makes the one key pair the connection service needs and prints it. Nothing is
// written to disk. See README.md for where each half goes.
import { generateKeyPairSync } from 'node:crypto'

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const { x, y } = publicKey.export({ format: 'jwk' })
const point = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')])

console.log(`CONNECTION_PUBLIC_KEY (the connection service, not secret):
${point.toString('base64url')}

CONNECTION_SIGNING_KEY (Netlify only, secret):
${privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')}`)

import { generateKeyPairSync } from 'node:crypto'
import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// New key pairs every run, so no key is ever in the repository. Two, as while
// the keys are being changed.
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  return {
    open: Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url'),
    secret: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')
  }
}
const [older, newer] = [keyPair(), keyPair()]

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        CONNECTION_PUBLIC_KEY: older.open,
        CONNECTION_PUBLIC_KEY_20260101000000: 'not a key',
        CONNECTION_PUBLIC_KEY_20260102000000: newer.open,
        TEST_SIGNING_KEY: older.secret,
        TEST_NEWER_SIGNING_KEY: newer.secret
      }
    }
  })],
  test: { include: ['test/**/*.test.ts'] }
})

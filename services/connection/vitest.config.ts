import { generateKeyPairSync } from 'node:crypto'
import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// A new key pair every run, so no key is ever in the repository.
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const { x, y } = publicKey.export({ format: 'jwk' })

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        CONNECTION_PUBLIC_KEY: Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url'),
        TEST_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')
      }
    }
  })],
  test: { include: ['test/**/*.test.ts'] }
})

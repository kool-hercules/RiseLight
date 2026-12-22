import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { inlineScripts, liveKitOrigins, scriptHash, writeSecurityHeaders } from '../scripts/security-headers.mjs'

const sha256 = (source: string) => `'sha256-${createHash('sha256').update(source).digest('base64')}'`

describe('inlineScripts', () => {
  it('picks executable inline scripts and skips external and data blocks', () => {
    const html = [
      '<script type="module" src="/_nuxt/entry.js" crossorigin></script>',
      '<script id="unhead:payload" type="application/json">{"title":"RiseLight"}</script>',
      '<script>window.__NUXT__={}</script>',
      '<script type="module">import "/x.js"</script>',
      '<SCRIPT type="text/javascript">a()</SCRIPT>'
    ].join('\n')
    expect(inlineScripts(html)).toEqual(['window.__NUXT__={}', 'import "/x.js"', 'a()'])
  })
})

describe('scriptHash', () => {
  it('is the CSP sha256 source of the exact script text', () => {
    expect(scriptHash('window.__NUXT__={}')).toBe(sha256('window.__NUXT__={}'))
  })
})

describe('liveKitOrigins', () => {
  it('always allows LiveKit Cloud, over https and wss', () => {
    expect(liveKitOrigins(undefined)).toEqual(['https://*.livekit.cloud', 'wss://*.livekit.cloud'])
    expect(liveKitOrigins('wss://project.livekit.cloud')).toEqual(['https://*.livekit.cloud', 'wss://*.livekit.cloud'])
  })

  it('adds a self-hosted server from LIVEKIT_URL', () => {
    expect(liveKitOrigins('wss://media.example.com:7880')).toEqual([
      'https://*.livekit.cloud', 'wss://*.livekit.cloud', 'https://media.example.com:7880', 'wss://media.example.com:7880'
    ])
    expect(liveKitOrigins('ws://localhost:7880').slice(2)).toEqual(['http://localhost:7880', 'ws://localhost:7880'])
  })

  it('refuses a malformed LIVEKIT_URL instead of writing a broken policy', () => {
    expect(() => liveKitOrigins('not a url')).toThrow('LIVEKIT_URL')
  })
})

describe('writeSecurityHeaders', () => {
  it('writes a Netlify _headers file whose CSP pins every inline script in the build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riselight-headers-'))
    try {
      mkdirSync(join(dir, 'monitor'))
      writeFileSync(join(dir, 'index.html'), '<script>one()</script><script type="application/json">{}</script>')
      writeFileSync(join(dir, 'monitor', 'index.html'), '<script>one()</script><script>two()</script>')
      writeSecurityHeaders(dir, undefined)

      const file = readFileSync(join(dir, '_headers'), 'utf8')
      const lines = file.trimEnd().split('\n')
      expect(lines[0]).toBe('/*')
      const headers = Object.fromEntries(lines.slice(1).map(line => {
        const colon = line.indexOf(':')
        return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()]
      }))
      const directives = Object.fromEntries((headers['Content-Security-Policy'] as string).split('; ').map(part => {
        const [name, ...values] = part.split(' ')
        return [name, values]
      }))

      expect(directives['script-src']).toEqual(["'self'", ...[sha256('one()'), sha256('two()')].sort()])
      expect(directives['default-src']).toEqual(["'self'"])
      expect(directives['style-src']).toEqual(["'self'"])
      expect(directives['img-src']).toEqual(["'self'", 'data:'])
      expect(directives['connect-src']).toEqual(["'self'", 'https://*.livekit.cloud', 'wss://*.livekit.cloud'])
      expect(directives['frame-ancestors']).toEqual(["'none'"])
      expect(directives['object-src']).toEqual(["'none'"])
      expect(headers['X-Frame-Options']).toBe('DENY')
      expect(headers['X-Content-Type-Options']).toBe('nosniff')
      expect(headers['Referrer-Policy']).toBe('no-referrer')
      expect(headers['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains; preload')
      expect(headers['Permissions-Policy']).toMatch(/^camera=\(self\), microphone=\(self\), /)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails when there is no build to read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riselight-headers-empty-'))
    try {
      expect(() => writeSecurityHeaders(dir, undefined)).toThrow('nuxt generate')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

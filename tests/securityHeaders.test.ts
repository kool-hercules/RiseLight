import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { apiOrigins, extraLiveKitOrigins, inlineScripts, liveKitOrigins, scriptHash, writeSecurityHeaders } from '../scripts/security-headers.mjs'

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

  it('also pins import maps, speculation rules and legacy JavaScript types, and skips every data block', () => {
    const html = [
      '<script type="importmap">{"imports":{}}</script>',
      '<script type="speculationrules">{"prerender":[]}</script>',
      '<script type="text/ecmascript">b()</script>',
      '<script type=" text/javascript ">c()</script>',
      '<script language="javascript">d()</script>',
      // Not an exact essence match, so the browser never runs it.
      '<script type="text/javascript; charset=utf-8">skip()</script>',
      '<script type=" application/json">{}</script>',
      '<script type="  ">spaces()</script>',
      '<script type="application/ld+json">{"@type":"WebApp"}</script>',
      '<script type="text/template"><p>x</p></script>'
    ].join('\n')
    expect(inlineScripts(html)).toEqual(['{"imports":{}}', '{"prerender":[]}', 'b()', 'c()', 'd()'])
  })
})

describe('scriptHash', () => {
  it('is the CSP sha256 source of the exact script text', () => {
    expect(scriptHash('window.__NUXT__={}')).toBe(sha256('window.__NUXT__={}'))
  })
})

describe('extraLiveKitOrigins', () => {
  it('adds nothing when unset or empty', () => {
    expect(extraLiveKitOrigins(undefined)).toEqual([])
    expect(extraLiveKitOrigins(' , ')).toEqual([])
  })

  it('allows each listed server over https and wss', () => {
    expect(extraLiveKitOrigins('wss://live.example.com, wss://spare.example.com:7443/')).toEqual([
      'https://live.example.com', 'wss://live.example.com', 'https://spare.example.com:7443', 'wss://spare.example.com:7443'
    ])
  })

  it('refuses anything that could write a broken or wider policy', () => {
    for (const value of ['live.example.com', 'ws://live.example.com', 'wss://*.example.com', "wss://live.example.com; script-src *", 'wss://live.example.com/path']) {
      expect(() => extraLiveKitOrigins(value), value).toThrow('LIVEKIT_EXTRA_ORIGINS')
    }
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

describe('apiOrigins', () => {
  it('adds the monitor API origin only when a build points it elsewhere', () => {
    expect(apiOrigins(undefined)).toEqual([])
    expect(apiOrigins('')).toEqual([])
    expect(apiOrigins('https://riselight.netlify.app/')).toEqual(['https://riselight.netlify.app'])
    expect(() => apiOrigins('riselight.netlify.app')).toThrow('NUXT_PUBLIC_MONITOR_API_BASE')
    expect(() => apiOrigins('capacitor://localhost')).toThrow('http(s)')
  })
})

const readHeaders = (dir: string) => {
  const lines = readFileSync(join(dir, '_headers'), 'utf8').trimEnd().split('\n')
  // The `/*` rule's own indented lines, up to the next path.
  const next = lines.findIndex((line, index) => index > 0 && line.startsWith('/'))
  const headers = Object.fromEntries(lines.slice(1, next === -1 ? undefined : next).map(line => {
    const colon = line.indexOf(':')
    return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()]
  }))
  const directives = Object.fromEntries((headers['Content-Security-Policy'] as string).split('; ').map(part => {
    const [name, ...values] = part.split(' ')
    return [name, values]
  }))
  return { lines, headers, directives }
}

const withBuild = (check: (dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'riselight-headers-'))
  try {
    writeFileSync(join(dir, 'index.html'), '<script>one()</script>')
    check(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('writeSecurityHeaders', () => {
  it('writes a Netlify _headers file whose CSP pins every inline script in the build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riselight-headers-'))
    try {
      mkdirSync(join(dir, 'monitor'))
      writeFileSync(join(dir, 'index.html'), '<script>one()</script><script type="application/json">{}</script>')
      writeFileSync(join(dir, 'monitor', 'index.html'), '<script>one()</script><script>two()</script>')
      writeSecurityHeaders(dir, {})

      const { lines, headers, directives } = readHeaders(dir)
      expect(lines[0]).toBe('/*')

      expect(directives['script-src']).toEqual(["'self'", ...[sha256('one()'), sha256('two()')].sort()])
      expect(directives['default-src']).toEqual(["'self'"])
      expect(directives['style-src']).toEqual(["'self'"])
      expect(directives['img-src']).toEqual(["'self'", 'data:'])
      expect(directives['connect-src']).toEqual(["'self'", 'https://*.livekit.cloud', 'wss://*.livekit.cloud'])
      expect(directives['frame-ancestors']).toEqual(["'none'"])
      expect(directives['frame-src']).toEqual(["'none'"])
      expect(directives['object-src']).toEqual(["'none'"])
      expect(headers['X-Frame-Options']).toBe('DENY')
      expect(headers['X-Content-Type-Options']).toBe('nosniff')
      expect(headers['Referrer-Policy']).toBe('no-referrer')
      expect(headers['Strict-Transport-Security']).toBe('max-age=31536000')
      expect(headers['Permissions-Policy']).toMatch(/^camera=\(self\), microphone=\(self\), /)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('serves the iOS app-links file as JSON, without repeating any other header', () => withBuild(dir => {
    writeSecurityHeaders(dir, {})
    expect(readFileSync(join(dir, '_headers'), 'utf8')).toMatch(/\n\/\.well-known\/apple-app-site-association\n {2}Content-Type: application\/json\n$/)
  }))

  it('fails when there is no build to read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riselight-headers-empty-'))
    try {
      expect(() => writeSecurityHeaders(dir, {})).toThrow('nuxt generate')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lets connect-src reach a self-hosted media server and a separate monitor API', () => withBuild(dir => {
    writeSecurityHeaders(dir, { LIVEKIT_URL: 'wss://media.example.com', NUXT_PUBLIC_MONITOR_API_BASE: 'https://api.example.com/base' })
    expect(readHeaders(dir).directives['connect-src']).toEqual([
      "'self'", 'https://*.livekit.cloud', 'wss://*.livekit.cloud', 'https://media.example.com', 'wss://media.example.com', 'https://api.example.com'
    ])
  }))

  it('allows the next media server before LIVEKIT_URL moves to it, and the old one after', () => withBuild(dir => {
    const both = ["'self'", 'https://*.livekit.cloud', 'wss://*.livekit.cloud', 'https://live.example.com', 'wss://live.example.com']
    writeSecurityHeaders(dir, { LIVEKIT_URL: 'wss://p.livekit.cloud', LIVEKIT_EXTRA_ORIGINS: 'wss://live.example.com' })
    expect(readHeaders(dir).directives['connect-src']).toEqual(both)
    writeSecurityHeaders(dir, { LIVEKIT_URL: 'wss://live.example.com', LIVEKIT_EXTRA_ORIGINS: 'wss://live.example.com' })
    expect(readHeaders(dir).directives['connect-src']).toEqual(both)
  }))

  it('fails a Netlify build that cannot see LIVEKIT_URL instead of writing a policy that may block it', () => withBuild(dir => {
    expect(() => writeSecurityHeaders(dir, { NETLIFY: 'true' })).toThrow('Builds scope')
    expect(() => writeSecurityHeaders(dir, { NETLIFY: 'true', LIVEKIT_URL: 'wss://p.livekit.cloud' })).not.toThrow()
  }))

  it("lets deploy previews and branch deploys frame Netlify's review Drawer, and nothing else", () => withBuild(dir => {
    for (const CONTEXT of ['deploy-preview', 'branch-deploy']) {
      writeSecurityHeaders(dir, { CONTEXT })
      expect(readHeaders(dir).directives['frame-src']).toEqual(['https://app.netlify.com'])
    }
    writeSecurityHeaders(dir, { CONTEXT: 'production' })
    expect(readHeaders(dir).directives['frame-src']).toEqual(["'none'"])
  }))
})

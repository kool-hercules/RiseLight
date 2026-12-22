// Writes the web build's security headers to `<publish dir>/_headers`, which
// Netlify serves from the publish directory (and e2e/serve.mjs mirrors, so the
// Playwright suite runs under the same policy). Runs after `nuxt generate`.
//
// It is a build step rather than static config because the prerendered HTML
// carries one inline script (`window.__NUXT__.config`, which embeds a fresh
// buildId every build). The CSP allows exactly that script by its SHA-256
// hash, so no 'unsafe-inline' is needed for scripts.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The live monitor's media server. LiveKit Cloud signals over wss:// and the
// client also calls https:// on the same hosts (region discovery, connection
// validation); regional hosts are deeper subdomains, which `*.` covers.
export const LIVEKIT_CLOUD_ORIGINS = ['https://*.livekit.cloud', 'wss://*.livekit.cloud']

const JS_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript'])

/** The contents of every inline (no `src`) executable script in an HTML document. */
export const inlineScripts = html => {
  const scripts = []
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attributes = match[1]
    if (/\ssrc\s*=/i.test(attributes)) continue
    const type = /\stype\s*=\s*["']?([^"'\s>]+)/i.exec(attributes)?.[1]?.toLowerCase() ?? ''
    // JSON data blocks (`type="application/json"`) never execute, so CSP ignores them.
    if (!JS_TYPES.has(type)) continue
    scripts.push(match[2])
  }
  return scripts
}

export const scriptHash = source => `'sha256-${createHash('sha256').update(source, 'utf8').digest('base64')}'`

/**
 * The origins the media connection needs: LiveKit Cloud always, plus the
 * LIVEKIT_URL host when it is set at build time and points somewhere else
 * (a self-hosted server).
 */
export const liveKitOrigins = liveKitUrl => {
  const origins = [...LIVEKIT_CLOUD_ORIGINS]
  if (!liveKitUrl) return origins
  let url
  try {
    url = new URL(liveKitUrl)
  } catch {
    throw new Error(`LIVEKIT_URL is not a valid URL: ${liveKitUrl}`)
  }
  if (url.hostname.endsWith('.livekit.cloud')) return origins
  const secure = url.protocol === 'wss:' || url.protocol === 'https:'
  origins.push(`${secure ? 'https' : 'http'}://${url.host}`, `${secure ? 'wss' : 'ws'}://${url.host}`)
  return origins
}

export const contentSecurityPolicy = ({ scriptHashes, connectOrigins }) => [
  "default-src 'self'",
  `script-src 'self' ${scriptHashes.join(' ')}`.trim(),
  "style-src 'self'",
  // data: is the family invitation QR code (rendered with qrcode.toDataURL).
  "img-src 'self' data:",
  // Camera/mic and LiveKit tracks play through srcObject (a MediaStream),
  // which media-src does not govern.
  "media-src 'self'",
  `connect-src 'self' ${connectOrigins.join(' ')}`,
  "font-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'"
].join('; ')

export const PERMISSIONS_POLICY = [
  // The nursery camera/mic and the parent QR scanner, this origin only.
  'camera=(self)',
  'microphone=(self)',
  'screen-wake-lock=(self)',
  'fullscreen=(self)',
  'autoplay=(self)',
  'display-capture=()',
  'geolocation=()',
  'payment=()',
  'usb=()',
  'bluetooth=()',
  'serial=()',
  'hid=()',
  'midi=()',
  'accelerometer=()',
  'gyroscope=()',
  'magnetometer=()',
  'browsing-topics=()'
].join(', ')

export const securityHeaders = ({ scriptHashes, connectOrigins }) => ({
  'Content-Security-Policy': contentSecurityPolicy({ scriptHashes, connectOrigins }),
  // Same value Netlify sends by default on *.netlify.app, so declaring it
  // here never weakens it, and a custom domain gets it too.
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  // Legacy twin of frame-ancestors 'none' for browsers that predate CSP 2.
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // Invitation links carry a pairing code in the query string; never send
  // any part of the URL to another origin.
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': PERMISSIONS_POLICY,
  'Cross-Origin-Opener-Policy': 'same-origin'
})

/** Netlify `_headers` file contents applying the headers to every path. */
export const headersFile = headers =>
  `/*\n${Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`).join('\n')}\n`

const htmlFiles = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const path = join(dir, entry.name)
  if (entry.isDirectory()) return htmlFiles(path)
  return entry.name.endsWith('.html') ? [path] : []
})

export const writeSecurityHeaders = (publicDir, liveKitUrl = process.env.LIVEKIT_URL) => {
  const files = htmlFiles(publicDir)
  if (files.length === 0) throw new Error(`No HTML found in ${publicDir}; run \`nuxt generate\` first.`)
  const scriptHashes = [...new Set(files.flatMap(file => inlineScripts(readFileSync(file, 'utf8')).map(scriptHash)))].sort()
  const headers = securityHeaders({ scriptHashes, connectOrigins: liveKitOrigins(liveKitUrl) })
  writeFileSync(join(publicDir, '_headers'), headersFile(headers))
  return { files, scriptHashes, headers }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const publicDir = resolve(process.argv[2] ?? '.output/public')
  const { files, scriptHashes } = writeSecurityHeaders(publicDir)
  console.log(`security headers: wrote ${join(publicDir, '_headers')} (${scriptHashes.length} inline script hash(es) from ${files.length} HTML file(s))`)
}

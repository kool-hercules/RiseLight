// Writes the web build's security headers to `<publish dir>/_headers`, which
// Netlify serves from the publish directory (and e2e/serve.mjs mirrors, so the
// Playwright suite runs under the same policy). Runs after `nuxt generate`.
//
// It is a build step rather than static config because the prerendered HTML
// carries one inline script (`window.__NUXT__.config`, which embeds a fresh
// buildId every build). The CSP allows exactly that script by its SHA-256
// hash, so no 'unsafe-inline' is needed for scripts.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The live monitor's media server. LiveKit Cloud signals over wss:// and the
// client also calls https:// on the same hosts (region discovery, connection
// validation); regional hosts are deeper subdomains, which `*.` covers.
export const LIVEKIT_CLOUD_ORIGINS = ['https://*.livekit.cloud', 'wss://*.livekit.cloud']

// Inline script types the browser runs, so script-src governs them: every
// JavaScript MIME type essence in the HTML spec (an exact match, so no
// parameters), modules, import maps and speculation rules. Anything else
// (`application/json`, `application/ld+json`, ...) is a data block that
// never runs, and CSP ignores it.
const EXECUTABLE_TYPES = new Set([
  '', 'module', 'importmap', 'speculationrules',
  'application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
  'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript',
  'text/x-ecmascript', 'text/x-javascript'
])

const attribute = (attributes, name) => {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attributes)
  return match ? (match[1] ?? match[2] ?? match[3]).toLowerCase() : null
}

// The HTML spec's script type: '' (classic JavaScript) for a missing or empty
// `type`, `text/<language>` for a legacy `language` attribute when `type` is
// missing, else `type` stripped of whitespace (all whitespace never runs).
const scriptType = attributes => {
  const type = attribute(attributes, 'type')
  if (type === '') return ''
  if (type !== null) return type.trim() || ' '
  const language = attribute(attributes, 'language')
  return language ? `text/${language}` : ''
}

/** The contents of every inline (no `src`) executable script in an HTML document. */
export const inlineScripts = html => {
  const scripts = []
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attributes = match[1]
    if (/\ssrc\s*=/i.test(attributes)) continue
    if (!EXECUTABLE_TYPES.has(scriptType(attributes))) continue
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

/**
 * The monitor API's origin when a web build points it somewhere else with
 * NUXT_PUBLIC_MONITOR_API_BASE (utils/monitorApi.ts); [] when it is unset,
 * which means this site's own functions.
 */
export const apiOrigins = apiBase => {
  if (!apiBase) return []
  let url
  try {
    url = new URL(apiBase)
  } catch {
    throw new Error(`NUXT_PUBLIC_MONITOR_API_BASE is not a valid URL: ${apiBase}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`NUXT_PUBLIC_MONITOR_API_BASE must be an http(s) URL for a web build: ${apiBase}`)
  }
  return [url.origin]
}

/**
 * The connection service's origin (services/connection), which nursery iPads
 * and phones keep a WebSocket to; [] when CONNECTION_SERVICE_URL is unset.
 */
export const connectionOrigins = serviceUrl => {
  if (!serviceUrl) return []
  let url
  try {
    url = new URL(serviceUrl)
  } catch {
    throw new Error(`CONNECTION_SERVICE_URL is not a valid URL: ${serviceUrl}`)
  }
  return [url.origin.replace(/^http/, 'ws')]
}

// Deploy previews and branch deploys get Netlify's review Drawer: its loader
// is same-origin (/.netlify/scripts/cdp) and it mounts an iframe from here.
export const NETLIFY_DRAWER_ORIGIN = 'https://app.netlify.com'
const REVIEW_CONTEXTS = new Set(['deploy-preview', 'branch-deploy'])

export const contentSecurityPolicy = ({ scriptHashes, connectOrigins, frameOrigins = [] }) => [
  "default-src 'self'",
  `script-src 'self' ${scriptHashes.join(' ')}`.trim(),
  "style-src 'self'",
  // data: is the family invitation QR code (rendered with qrcode.toDataURL).
  "img-src 'self' data:",
  // Camera/mic and LiveKit tracks play through srcObject (a MediaStream),
  // which media-src does not govern. blob: is the ring's own sound, made on the
  // page (utils/roomAlarm.ts), for a device whose Web Audio may give nothing.
  "media-src 'self' blob:",
  `connect-src 'self' ${connectOrigins.join(' ')}`,
  "font-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  frameOrigins.length ? `frame-src ${frameOrigins.join(' ')}` : "frame-src 'none'",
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

export const securityHeaders = ({ scriptHashes, connectOrigins, frameOrigins }) => ({
  'Content-Security-Policy': contentSecurityPolicy({ scriptHashes, connectOrigins, frameOrigins }),
  // This host only: a custom domain's owner should opt its other subdomains
  // and the preload list in deliberately, not through this app. On
  // *.netlify.app Netlify replaces it with its own preloaded value (checked
  // on a deploy preview), so nothing is merged or weakened there.
  'Strict-Transport-Security': 'max-age=31536000',
  // Legacy twin of frame-ancestors 'none' for browsers that predate CSP 2.
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // Invitation links carry a pairing code in the query string; never send
  // any part of the URL to another origin.
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': PERMISSIONS_POLICY,
  'Cross-Origin-Opener-Policy': 'same-origin'
})

// iOS reads this to learn that invitation links open the app. It has no file
// extension, so it needs its type spelled out.
export const APP_LINKS_PATH = '/.well-known/apple-app-site-association'

/**
 * Netlify `_headers` file contents applying the headers to every path. The
 * start page also empties the browser's own cache of this site: WebKit keeps a
 * script that failed offline there, and the page stays blank online too. What
 * the offline worker saved is not part of it. Safari knows this header from
 * version 17 on. Temporary: remove it once both nursery iPads run the worker
 * that saves whole builds (README, "Offline worker", says how to tell).
 */
export const headersFile = headers =>
  `/*\n${Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`).join('\n')}\n` +
  '/\n  Clear-Site-Data: "cache"\n' +
  `${APP_LINKS_PATH}\n  Content-Type: application/json\n`

const htmlFiles = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const path = join(dir, entry.name)
  if (entry.isDirectory()) return htmlFiles(path)
  return entry.name.endsWith('.html') ? [path] : []
})

/**
 * Reads the build in `publicDir` and writes its `_headers`. `env` is the build
 * environment: LIVEKIT_URL, NUXT_PUBLIC_MONITOR_API_BASE and
 * CONNECTION_SERVICE_URL (which needs the Builds scope too) widen connect-src,
 * and Netlify's CONTEXT lets previews frame the review Drawer.
 */
export const writeSecurityHeaders = (publicDir, env = process.env) => {
  // The media server is chosen at runtime (media-token sends LIVEKIT_URL as
  // wsUrl), but the CSP is fixed at build time. A Netlify build that can't see
  // LIVEKIT_URL would write a policy blocking a self-hosted server, so it
  // fails instead: give the variable the Builds scope (and redeploy after
  // changing it).
  if (env.NETLIFY === 'true' && !env.LIVEKIT_URL) {
    throw new Error('LIVEKIT_URL is not visible to the build. Give it the Builds scope in Netlify so the CSP allows the media server.')
  }
  const files = htmlFiles(publicDir)
  if (files.length === 0) throw new Error(`No HTML found in ${publicDir}; run \`nuxt generate\` first.`)
  const scriptHashes = [...new Set(files.flatMap(file => inlineScripts(readFileSync(file, 'utf8')).map(scriptHash)))].sort()
  const connectOrigins = [...new Set([...liveKitOrigins(env.LIVEKIT_URL), ...apiOrigins(env.NUXT_PUBLIC_MONITOR_API_BASE), ...connectionOrigins(env.CONNECTION_SERVICE_URL)])]
  const frameOrigins = REVIEW_CONTEXTS.has(env.CONTEXT) ? [NETLIFY_DRAWER_ORIGIN] : []
  const headers = securityHeaders({ scriptHashes, connectOrigins, frameOrigins })
  writeFileSync(join(publicDir, '_headers'), headersFile(headers))
  return { files, scriptHashes, headers }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // `nuxt generate` reads .env, so the policy must too, or it would disagree
  // with the app it was built for. Variables already set win, as in Nuxt.
  if (existsSync('.env')) process.loadEnvFile?.('.env')
  const publicDir = resolve(process.argv[2] ?? '.output/public')
  const { files, scriptHashes } = writeSecurityHeaders(publicDir)
  console.log(`security headers: wrote ${join(publicDir, '_headers')} (${scriptHashes.length} inline script hash(es) from ${files.length} HTML file(s))`)
}

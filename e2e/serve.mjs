// Serves the `nuxt generate` output the way a plain static host would: files
// as-is, and a real 404 for anything else (no SPA fallback), so the offline
// specs can see what the service worker does with an error navigation. Like
// Netlify, it sends the headers from the build's `_headers` file, so every
// spec runs under the production CSP.
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'

const root = resolve(process.argv[2] ?? '.output/public')
const port = Number(process.env.E2E_PORT ?? 4310)

// Without a build every spec would fail on a 404 page; say why instead.
if (!existsSync(join(root, 'index.html'))) {
  console.error(`e2e: no build at ${root}. Run \`npm run generate\` first (or \`npm run e2e\`).`)
  process.exit(1)
}

if (!existsSync(join(root, '_headers'))) {
  console.error(`e2e: no _headers in ${root}. Run \`npm run generate\` (not bare \`nuxt generate\`).`)
  process.exit(1)
}

// Netlify's `_headers` format: a path pattern line, then indented
// `Name: value` lines. Only the patterns the build writes (exact paths and a
// trailing `/*`) are supported.
const headerRules = []
for (const [index, line] of readFileSync(join(root, '_headers'), 'utf8').split('\n').entries()) {
  if (!line.trim() || line.trim().startsWith('#')) continue
  if (!/^\s/.test(line)) {
    if (!line.startsWith('/')) throw new Error(`e2e: _headers line ${index + 1} is neither a path nor an indented header: ${line}`)
    headerRules.push({ pattern: line.trim(), headers: [] })
    continue
  }
  const colon = line.indexOf(':')
  const rule = headerRules.at(-1)
  if (!rule || colon <= 0) throw new Error(`e2e: _headers line ${index + 1} is not \`  Name: value\` under a path: ${line}`)
  rule.headers.push([line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()])
}

// Like Netlify, a header set by several matching rules (or twice in one)
// gets every value, comma-joined.
const headersFor = pathname => {
  const headers = {}
  for (const rule of headerRules) {
    const matches = rule.pattern.endsWith('/*') ? pathname.startsWith(rule.pattern.slice(0, -1)) : pathname === rule.pattern
    if (!matches) continue
    for (const [name, value] of rule.headers) headers[name] = name in headers ? `${headers[name]}, ${value}` : value
  }
  return headers
}

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json'
}

createServer(async (request, response) => {
  let pathname
  try {
    pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname)
  } catch {
    // A malformed escape (`/%E0%A4%A`) would otherwise throw out of this
    // handler and take the whole server down mid-run.
    response.writeHead(400, headersFor('/')).end()
    return
  }
  const file = resolve(root, `.${pathname.endsWith('/') ? `${pathname}index.html` : pathname}`)

  // Inside the root only: compare with a trailing separator so a sibling such
  // as `public-secret` doesn't pass as a prefix of `public`.
  if (!file.startsWith(root + sep)) {
    response.writeHead(403, headersFor(pathname)).end()
    return
  }

  try {
    const body = await readFile(file)
    response.writeHead(200, {
      ...headersFor(pathname),
      'content-type': types[extname(file)] ?? 'application/octet-stream',
      // Revalidate so a rebuilt app is never masked by the HTTP cache.
      'cache-control': 'no-cache'
    }).end(body)
  } catch {
    response.writeHead(404, { ...headersFor(pathname), 'content-type': 'text/html; charset=utf-8' }).end('<h1>Not found (e2e server)</h1>')
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`e2e static server on http://127.0.0.1:${port} serving ${root}`)
})

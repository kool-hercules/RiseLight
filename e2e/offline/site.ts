import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { writeSecurityHeaders } from '../../scripts/security-headers.mjs'

// Deploys of the site, and a host that serves one at a time as Netlify does:
// another deploy takes every older file away, and a missing file is answered
// with the start page and a 200 (netlify.toml).

export interface Deploy { dir: string; id: string; files: string[] }

const buildFiles = (dir: string): string[] =>
  (readdirSync(join(dir, '_nuxt'), { recursive: true }) as string[]).map(name => `/_nuxt/${name}`).filter(path => statSync(join(dir, path)).isFile())

const read = (dir: string): Deploy => ({
  dir,
  id: JSON.parse(readFileSync(join(dir, '_nuxt/builds/latest.json'), 'utf8')).id,
  files: buildFiles(dir)
})

const made: string[] = []
export const removeDeploys = () => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }) }

/**
 * The build in .output/public as another deploy: every script and style under a
 * new name and a new build id, the pictures unchanged, as when the code changed.
 * With OFFLINE_DEPLOYS set, `<name>` is a real build kept in that folder.
 *   before   with the worker from before builds were saved whole
 *   worker   the worker itself changed too
 *   like     the scripts and styles of that other deploy, unchanged
 */
export const deploy = (name: string, { before = false, worker = false, like = name } = {}): Deploy => {
  if (process.env.OFFLINE_DEPLOYS) return read(resolve(process.env.OFFLINE_DEPLOYS, name))
  const dir = mkdtempSync(join(tmpdir(), 'riselight-deploy-'))
  made.push(dir)
  cpSync('.output/public', dir, { recursive: true })
  const { id } = read(dir)
  const names = buildFiles(dir).filter(path => /\.(js|css)$/.test(path)).map(path => path.slice('/_nuxt/'.length))
  const renamed = (file: string) => file.replace(/\.(js|css)$/, `-${like}.$1`)
  const change = (text: string) => {
    let changed = text.replaceAll(id, `${id.slice(0, -name.length)}${name}`)
    for (const file of names) changed = changed.replaceAll(file, renamed(file))
    return changed
  }
  for (const path of (readdirSync(dir, { recursive: true }) as string[]).filter(path => /\.(html|js|css|json)$/.test(path))) {
    const from = join(dir, path)
    const text = change(readFileSync(from, 'utf8'))
    const to = path.startsWith('_nuxt') && /\.(js|css)$/.test(path) ? join(dir, renamed(path)) : path.includes(id) ? join(dir, change(path)) : from
    if (to !== from) rmSync(from)
    writeFileSync(to, text)
  }
  writeSecurityHeaders(dir, {})
  if (before) {
    writeFileSync(join(dir, 'sw.js'), `${readFileSync('e2e/offline/worker-v5.js', 'utf8')}\n// ${name}\n`)
    writeFileSync(join(dir, '_headers'), readFileSync(join(dir, '_headers'), 'utf8').replace(/^\/\n.*\n/m, ''))
    rmSync(join(dir, 'offline-files.json'))
  } else {
    if (worker) writeFileSync(join(dir, 'sw.js'), `${readFileSync(join(dir, 'sw.js'), 'utf8')}\n// ${name}\n`)
    const { status, stderr } = spawnSync(process.execPath, ['scripts/offline-files.mjs', dir], { encoding: 'utf8' })
    if (status) throw new Error(stderr)
  }
  return read(dir)
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=UTF-8', '.js': 'application/javascript; charset=UTF-8', '.css': 'text/css; charset=UTF-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.webmanifest': 'application/manifest+json'
}

/** The emergency worker that README.md keeps ready: it takes the offline worker off a device. */
export const KILL_FILE = /```js\n(\/\/ Takes the offline worker off[^]*?)```/.exec(readFileSync('README.md', 'utf8'))![1]!

/** The headers of `_headers` for this path. */
const headersFor = (dir: string, pathname: string) => {
  const headers: Record<string, string> = {}
  let applies = false
  for (const line of readFileSync(join(dir, '_headers'), 'utf8').split('\n')) {
    const [, name, value] = /^\s+([^:]+): (.*)$/.exec(line) ?? []
    if (!name) applies = line === '/*' || line === pathname
    // Over http here, and this host never comes back on https.
    else if (applies && name !== 'Strict-Transport-Security') headers[name.toLowerCase()] = value!
  }
  return headers
}

export class Site {
  /** Answers a request itself, or returns false. An answer that never ends is a stalled one. */
  trouble: ((path: string, response: ServerResponse) => boolean) | null = null
  /** Served as /sw.js, whatever the deploy has. */
  worker: string | null = null
  asked: string[] = []
  private offline = false
  private server = createServer((request, response) => {
    if (this.offline) return void request.socket.destroy()
    const { pathname } = new URL(request.url!, 'http://site')
    this.asked.push(pathname)
    if (this.trouble?.(pathname, response)) return
    let file = join(this.now.dir, pathname)
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html')
    if (!existsSync(file)) file = join(this.now.dir, 'index.html')
    const body = pathname === '/sw.js' && this.worker ? Buffer.from(this.worker) : readFileSync(file)
    const etag = `"${createHash('sha1').update(body).digest('hex')}"`
    const headers = {
      ...headersFor(this.now.dir, pathname),
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'public,max-age=0,must-revalidate', vary: 'Accept-Encoding', etag
    }
    // Netlify sends none of the site's own headers with a 304.
    if (request.headers['if-none-match'] === etag) response.writeHead(304, { etag }).end()
    else response.writeHead(200, { ...headers, 'content-length': String(body.length) }).end(body)
  })

  constructor(public now: Deploy) {}
  async open(): Promise<this> {
    await new Promise<void>(done => this.server.listen(0, '127.0.0.1', done))
    return this
  }
  get url() { return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/` }
  /** No Wi-Fi: what is under way breaks off too. The browser's own offline switch does not reach every worker. */
  wifi(on: boolean) {
    this.offline = !on
    if (!on) this.server.closeAllConnections()
  }
  close() {
    this.server.closeAllConnections()
    this.server.close()
  }
}

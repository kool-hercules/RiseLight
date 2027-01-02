import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceCredential } from '../types/monitor'
import { forgetNoticeSettings, getNoticeChoice, getNoticeSettings, saveNoticeSetting, sendRoomNotice } from '../utils/monitorApi'
import { isMonitorApiPath } from '../utils/monitorCache'
import { build, loadServiceWorker, response } from './helpers/swHarness'

// Every API route Netlify serves (netlify.toml redirects, bar the SPA
// fallback), with a sample id, plus the functions they point at.
const apiPaths = (): string[] => {
  const routes = [...readFileSync('netlify.toml', 'utf8').matchAll(/from = "([^"]+)"/g)]
    .map(match => match[1])
    .filter(from => from !== '/*')
    .map(from => from.replace(':id', '0f8a2c1e-3b4d-4e5f-8a9b-0c1d2e3f4a5b').replace(':provider', 'google'))
  return [...routes, '/.netlify/functions/pairing-requests?id=abc', '/.netlify/functions/family-devices']
}

afterEach(() => vi.unstubAllGlobals())

describe('service worker', () => {
  it('never replaces the cached app shell with an error or redirected page', async () => {
    let online = true
    const site = build('one', ['/_nuxt/a.js'])
    const sw = loadServiceWorker(async path => {
      if (!online) throw new TypeError('offline')
      if (path === '/missing') return response('not found', { status: 404 })
      if (path === '/portal') return response('hotel wifi login', { redirected: true })
      return site(path)
    })

    await sw.start()
    expect(await (await sw.navigate('/missing'))?.text()).toBe('not found')
    expect(await (await sw.navigate('/portal'))?.text()).toBe('hotel wifi login')
    online = false
    expect(await (await sw.navigate('/'))?.text()).toBe('start page of one')
  })

  const nothing = () => new Promise<Response>(() => {})

  it('takes over and ends every event, whatever never answers', async () => {
    const sw = loadServiceWorker(nothing, { 'riselight-v5': { '/': response('start page of before') } })
    await sw.fire('install')
    // Installed already, and not yet under a page that may still be loading.
    expect(sw.tookOver()).toBe(false)
    await vi.waitFor(() => expect(sw.tookOver()).toBe(true))
    await sw.fire('activate')
    expect(await (await sw.navigate('/'))?.text()).toBe('start page of before')
    await sw.pageSays(['one'], 'one', ['/_nuxt/a.js']).catch(() => undefined)
    await expect(sw.request('/icon.svg')).rejects.toThrow()
  })

  it('opens the page of the site, and says so in the log, while no build can be saved whole, and the page saved before offline', async () => {
    const files = ['/_nuxt/a.js', '/_nuxt/b.js']
    const site = build('one', files)
    const before = () => ({ 'riselight-v5': { '/': response('start page of before') } })
    let online = true
    const sites = {
      'a 404': async (path: string) => path === '/_nuxt/b.js' ? response('gone', { status: 404 }) : site(path),
      'the start page in its place': async (path: string) => path === '/_nuxt/b.js' ? response('start page of one') : site(path),
      'another deploy since the list': async (path: string) => path === '/' ? response('start page of two') : site(path),
      'no answer': (path: string) => path === '/_nuxt/b.js' ? nothing() : site(path)
    }
    for (const [what, network] of Object.entries(sites)) {
      online = true
      const sw = loadServiceWorker(path => online ? network(path) : Promise.reject(new TypeError('offline')), before())
      await sw.start()
      expect(await (await sw.navigate('/'))?.text(), what).toBe(what.startsWith('another') ? 'start page of two' : 'start page of one')
      expect(sw.log[0]?.[0], what).toContain('is not saved')
      online = false
      expect(await (await sw.navigate('/'))?.text(), what).toBe('start page of before')
    }
    const full = loadServiceWorker(site, before(), { full: true })
    await full.start()
    await vi.waitFor(() => expect(full.tookOver()).toBe(true))
    expect(await (await full.navigate('/'))?.text()).toBe('start page of one')

    const sw = loadServiceWorker(site, before())
    await sw.start()
    for (const path of ['/', ...files]) expect(sw.cached(path), path).toBe(true)
    expect(await (await sw.navigate('/'))?.text()).toBe('start page of one')
    expect(sw.log).toEqual([])
  })

  it('starts without an icon that is gone', async () => {
    const site = build('one', ['/_nuxt/a.js'])
    const sw = loadServiceWorker(async path => path === '/icon.svg' ? response('start page of one') : site(path))
    await sw.start()
    expect(sw.cached('/')).toBe(true)
    expect(sw.cached('/icon.svg')).toBe(false)
  })

  it('opens the newest build once it is whole, and the older one until then', async () => {
    const two = build('two', ['/_nuxt/b.js'])
    let site = build('one', ['/_nuxt/a.js'])
    const sw = loadServiceWorker(path => site(path))
    await sw.start()
    site = async path => path === '/_nuxt/b.js' ? response('gone', { status: 404 }) : two(path)
    expect(await (await sw.navigate('/'))?.text()).toBe('start page of one')
    site = two
    expect(await (await sw.navigate('/'))?.text()).toBe('start page of two')
  })

  it('removes a build once no open page needs it, and nothing while a page says nothing', async () => {
    let site = build('one', ['/_nuxt/a.js', '/_nuxt/same.js'])
    const sw = loadServiceWorker(path => site(path), { 'riselight-v5': { '/_nuxt/before.js': response('before', { type: 'text/plain' }) } })
    await sw.start()
    site = build('two', ['/_nuxt/b.js', '/_nuxt/same.js'])
    await sw.navigate('/')

    await sw.pageSays(['new', 'silent'], 'new', ['/_nuxt/b.js'])
    expect(await (await sw.request('/_nuxt/before.js')).response?.text()).toBe('before')
    expect(sw.cached('/_nuxt/a.js')).toBe(true)
    await sw.pageSays(['new', 'before'], 'before', ['/_nuxt/before.js'])
    expect(sw.cached('/_nuxt/before.js')).toBe(true)
    await sw.pageSays(['new', 'old'], 'old', ['/_nuxt/a.js', '/_nuxt/same.js'])
    expect(sw.cached('/_nuxt/before.js')).toBe(false)
    expect(sw.cached('/_nuxt/a.js')).toBe(true)
    await sw.pageSays(['new'], 'new', ['/_nuxt/b.js', '/_nuxt/builds/latest.json?1'])
    expect(sw.cached('/_nuxt/a.js')).toBe(false)
    for (const path of ['/', '/_nuxt/b.js', '/_nuxt/same.js']) expect(sw.cached(path), path).toBe(true)
  })

  it('removes nothing where it cannot keep a save and the tidying apart', async () => {
    let site = build('one', ['/_nuxt/a.js'])
    const sw = loadServiceWorker(path => site(path), {}, { locks: false })
    await sw.start()
    await sw.navigate('/')
    site = build('two', ['/_nuxt/b.js'])
    expect(await (await sw.navigate('/'))?.text()).toBe('start page of two')
    await sw.pageSays(['new'], 'new', ['/_nuxt/b.js'])
    expect(sw.cached('/_nuxt/a.js')).toBe(true)
  })

  describe('monitor API', () => {
    it('knows every API route in netlify.toml', () => {
      const paths = apiPaths()
      expect(paths.length).toBeGreaterThanOrEqual(8)
      for (const path of paths) expect(isMonitorApiPath(new URL(path, 'https://x.test').pathname), path).toBe(true)
      for (const path of ['/', '/monitor/', '/_nuxt/entry.js', '/icons/icon-192.png', '/pairing-requestsX', '/family-devicesfoo', '/sign-in/', '/accounts']) {
        expect(isMonitorApiPath(path), path).toBe(false)
      }
    })

    it('never caches or answers an API request, so a device secret is never stored', async () => {
      const secret = JSON.stringify({ status: 'approved', credential: { secret: 'top-secret' } })
      const sw = loadServiceWorker(async () => response(secret))
      for (const path of apiPaths()) {
        const { handled } = await sw.request(path, { Authorization: 'Device id.secret' })
        expect(handled, path).toBe(false)
        expect((await sw.request(path, { 'x-pairing-device-secret': 'pairing-secret' })).handled, path).toBe(false)
        // With no secret header too: the route alone decides.
        expect((await sw.request(path)).handled, path).toBe(false)
        expect(await sw.navigate(path), path).toBeUndefined()
        expect(sw.cached(path), path).toBe(false)
      }
    })

    it('lets every request about alerts go, which also carries its secret header', async () => {
      const sent: { path: string; headers: Headers }[] = []
      vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        sent.push({ path, headers: new Headers(init.headers) })
        return Response.json({ taken: true, offered: true, forgotten: true })
      })
      const phone = { deviceId: 'id', secret: 'secret', monitorId: 'room' } as DeviceCredential
      const { signal } = new AbortController()
      await sendRoomNotice(phone, { id: 'one', notice: 'sound' }, signal)
      await getNoticeChoice(phone, signal)
      await getNoticeSettings(phone, signal)
      await saveNoticeSetting(phone, { nurseryId: 'room', choice: 'sound' }, signal)
      await forgetNoticeSettings(phone, signal)
      expect(sent.map(({ path }) => path)).toEqual(['/room-notice', '/room-notice', '/notice-settings', '/notice-settings', '/notice-settings'])

      const sw = loadServiceWorker(async () => response('private'), {
        'riselight-v5': Object.fromEntries(sent.map(({ path }) => [path, response('stale')]))
      })
      for (const { path, headers } of sent) {
        expect(headers.get('authorization'), path).toBe('Device id.secret')
        // The worker sees each as a GET here, the only kind it ever looks at.
        expect((await sw.request(path, Object.fromEntries(headers))).handled, path).toBe(false)
      }
    })

    it('never caches a request that carries credentials, whatever its path', async () => {
      const sw = loadServiceWorker(async () => response('private'))
      for (const header of ['authorization', 'X-Pairing-Device-Secret']) {
        const { handled } = await sw.request('/icons/icon-192.png', { [header]: 'secret' })
        expect(handled, header).toBe(false)
      }
      expect(sw.cached('/icons/icon-192.png')).toBe(false)
    })

    it('does not serve a stale API response offline from a cache an older worker filled', async () => {
      const sw = loadServiceWorker(async () => { throw new TypeError('offline') }, {
        'riselight-v5': { '/family-devices': response('stale family list') }
      })
      const { handled } = await sw.request('/family-devices')
      expect(handled).toBe(false)
    })

    it('does not let an API page opened in the browser become the offline shell', async () => {
      let online = true
      const site = build('one', ['/_nuxt/a.js'])
      const sw = loadServiceWorker(async path => {
        if (!online) throw new TypeError('offline')
        return path.includes('pairing-requests') ? response('{"credential":{"secret":"s"}}') : site(path)
      })
      await sw.start()
      // Not handled: the browser goes to the network itself.
      expect(await sw.navigate('/pairing-requests/abc')).toBeUndefined()
      online = false
      expect(await (await sw.navigate('/'))?.text()).toBe('start page of one')
      const kept = await Promise.all([...sw.caches.values()].flatMap(store => [...store.values()].map(value => value.clone().text())))
      expect(kept.filter(text => text.includes('secret'))).toEqual([])
    })

    it('deletes the older caches, which may hold API responses, when it takes over', async () => {
      const sw = loadServiceWorker(async path => response(`file ${path}`), {
        'riselight-v4': {
          '/': response('old shell'),
          '/pairing-requests/abc': response('{"credential":{"secret":"s"}}'),
          '/family-devices': response('family')
        }
      })
      await sw.fire('activate')
      expect([...sw.caches.keys()]).not.toContain('riselight-v4')
      expect(sw.cached('/pairing-requests/abc')).toBe(false)
      expect(sw.cached('/family-devices')).toBe(false)
    })
  })

  it('keeps nothing but the build, whatever the page asks for', async () => {
    let online = true
    const site = build('one', ['/_nuxt/a.js'])
    const sw = loadServiceWorker(async path => {
      if (!online) throw new TypeError('offline')
      return site(path)
    })
    await sw.start()
    const kept = [...sw.caches.get('riselight-v6')!.keys()]
    expect((await sw.request('/icons/icon-192.png')).handled).toBe(true)
    expect((await sw.request('/manifest.webmanifest')).handled).toBe(true)
    expect((await sw.request('/_nuxt/other.js')).handled).toBe(true)
    expect((await sw.request('/report.json')).handled).toBe(false)
    await sw.navigate('/monitor/')
    expect([...sw.caches.get('riselight-v6')!.keys()]).toEqual(kept)

    online = false
    expect(await (await sw.request('/icons/icon-192.png')).response?.text()).toContain('icon-192')
  })
})

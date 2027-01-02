import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceCredential } from '../types/monitor'
import { forgetNoticeSettings, getNoticeChoice, getNoticeSettings, saveNoticeSetting, sendRoomNotice } from '../utils/monitorApi'
import { isMonitorApiPath } from '../utils/monitorCache'
import { loadServiceWorker, response } from './helpers/swHarness'

// Every API route Netlify serves (netlify.toml redirects, bar the SPA
// fallback), with a sample id, plus the functions they point at.
const apiPaths = (): string[] => {
  const routes = [...readFileSync('netlify.toml', 'utf8').matchAll(/from = "([^"]+)"/g)]
    .map(match => match[1])
    .filter(from => from !== '/*')
    .map(from => from.replace(':id', '0f8a2c1e-3b4d-4e5f-8a9b-0c1d2e3f4a5b').replace(':provider', 'google'))
  return [...routes, '/.netlify/functions/pairing-requests?id=abc', '/.netlify/functions/family-devices']
}

// The alert routes are not in the list of public/sw.js yet; the next worker adds
// them. Until then it lets them go for other reasons, tested on their own below.
const NOT_LISTED_YET = ['/room-notice', '/notice-settings']

afterEach(() => vi.unstubAllGlobals())

describe('service worker', () => {
  it('never replaces the cached app shell with an error or redirected page', async () => {
    let online = true
    const sw = loadServiceWorker(async url => {
      if (!online) {
        throw new TypeError('offline')
      }
      if (url.endsWith('/missing')) {
        return response('not found', 404)
      }
      if (url.endsWith('/portal')) {
        return response('hotel wifi login', 200, true)
      }
      return response('app shell')
    })

    await sw.navigate('/')
    await sw.navigate('/missing')
    await sw.navigate('/portal')
    online = false
    expect((await sw.navigate('/'))?.body).toBe('app shell')
  })

  it('caches the build files the page already loaded, so the first visit is enough to launch offline', async () => {
    const sw = loadServiceWorker(async url => response(`file ${url}`))
    // Performance entries list a file once per fetch, so duplicates are normal.
    await sw.message({ type: 'cache-urls', urls: ['/_nuxt/entry.abc123.js', '/_nuxt/entry.abc123.css', '/_nuxt/entry.abc123.js', 'https://elsewhere.test/x.js'] })
    expect(sw.cached('/_nuxt/entry.abc123.js')).toBe(true)
    expect(sw.cached('/_nuxt/entry.abc123.css')).toBe(true)
    expect(sw.cached('https://elsewhere.test/x.js')).toBe(false)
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
        // With no secret header too: the route alone decides, bar those not listed yet.
        if (!NOT_LISTED_YET.includes(path)) {
          expect((await sw.request(path)).handled, path).toBe(false)
          expect(await sw.navigate(path), path).toBeUndefined()
        }
        expect(sw.cached(path), path).toBe(false)
      }
    })

    it('lets every request about alerts go by its secret header, as the worker does not list those routes yet', async () => {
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
        'riselight-v5': Object.fromEntries(NOT_LISTED_YET.map(path => [path, response('stale')]))
      })
      for (const { path, headers } of sent) {
        expect(headers.get('authorization'), path).toBe('Device id.secret')
        // The worker sees each as a GET here, the only kind it ever looks at.
        expect((await sw.request(path, Object.fromEntries(headers))).handled, path).toBe(false)
      }
      for (const path of NOT_LISTED_YET) expect([...sw.caches.values()].map(store => store.get(sw.key(path))?.body)).toEqual(['stale'])
    })

    it('stores nothing of the alert routes without a secret header either', async () => {
      // All the server says then is that it doesn't know who asks.
      const sw = loadServiceWorker(async () => response('who are you', 401))
      for (const path of NOT_LISTED_YET) {
        expect((await sw.request(path)).handled, path).toBe(false)
        await sw.navigate(path)
      }
      expect([...sw.caches.values()].flatMap(store => [...store.keys()])).toEqual([])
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
      const sw = loadServiceWorker(async url => {
        if (!online) throw new TypeError('offline')
        return response(url.includes('pairing-requests') ? '{"credential":{"secret":"s"}}' : 'app shell')
      })
      await sw.navigate('/')
      // Not handled: the browser goes to the network itself.
      expect(await sw.navigate('/pairing-requests/abc')).toBeUndefined()
      online = false
      expect((await sw.navigate('/'))?.body).toBe('app shell')
      expect([...sw.caches.values()].some(store => [...store.values()].some(value => value.body.includes('secret')))).toBe(false)
    })

    it('deletes the older caches, which may hold API responses, when it takes over', async () => {
      const sw = loadServiceWorker(async url => response(`file ${url}`), {
        'riselight-v4': {
          '/': response('old shell'),
          '/pairing-requests/abc': response('{"credential":{"secret":"s"}}'),
          '/family-devices': response('family')
        }
      })
      await sw.activate()
      expect([...sw.caches.keys()]).not.toContain('riselight-v4')
      expect(sw.cached('/pairing-requests/abc')).toBe(false)
      expect(sw.cached('/family-devices')).toBe(false)
    })
  })

  it('caches only allow-listed static files, not arbitrary same-origin GETs', async () => {
    let online = true
    const sw = loadServiceWorker(async url => {
      if (!online) throw new TypeError('offline')
      return response(`file ${url}`)
    })
    expect((await sw.request('/icons/icon-192.png')).handled).toBe(true)
    expect((await sw.request('/manifest.webmanifest')).handled).toBe(true)
    expect((await sw.request('/_nuxt/builds/meta/abc.json')).handled).toBe(true)
    expect((await sw.request('/report.json')).handled).toBe(false)
    expect(sw.cached('/icons/icon-192.png')).toBe(true)
    expect(sw.cached('/_nuxt/builds/meta/abc.json')).toBe(true)
    expect(sw.cached('/report.json')).toBe(false)

    online = false
    expect((await sw.request('/icons/icon-192.png')).response?.body).toContain('icon-192')
  })
})

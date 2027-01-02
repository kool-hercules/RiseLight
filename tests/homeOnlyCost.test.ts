// @vitest-environment happy-dom
import { generateKeyPairSync } from 'node:crypto'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { FakePeer, describeAs, print } from './helpers/fakePeer'
import { signGrant } from './helpers/signGrant'

// How often a family that watches over the home Wi-Fi alone calls our server: the calls
// of all of them come out of one monthly allowance. The real watching page and the real
// iPad's side, with only the network, the picture and the sound made up. Every call
// counts, whatever makes it.

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'web', isNativePlatform: () => false, isPluginAvailable: () => false }, registerPlugin: () => ({})
}))
vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
const phone = { deviceId: 'phone', secret: 's', role: 'owner', monitorId: 'maya', householdId: 'h', displayName: 'Phone' }
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: ref(phone), ready: ref(true), error: ref(null), load: async () => undefined, save: vi.fn(), clear: vi.fn() })
}))

const streams = vi.hoisted(() => new Map<string, () => void>())
/** Its stream stops, and doesn't come back. */
const lose = (id: string) => streams.get(id)!()
/** The stream is made up; the line, the ticket and the grant are the real ones. */
vi.mock('../utils/direct/homeRoom', async original => {
  const { openPhoneSignal } = await import('../utils/direct/signal')
  const { createIdentity } = await import('../utils/direct/grant')
  const { getDirectGrant } = await import('../utils/monitorApi')
  return {
    ...await original<typeof import('../utils/direct/homeRoom')>(),
    openHomeRoom: ({ credential, nurseryId, refused }: any, events: any) => {
      const identity = createIdentity(fingerprint => getDirectGrant(credential, fingerprint, nurseryId))
      const signal = openPhoneSignal(credential, nurseryId, identity.with, identity.outdated, refused)
      // As phone.ts does, once it is connected.
      const renewing = setInterval(() => { void identity.get().catch(() => undefined) }, 60 * 60_000)
      const track = (kind: string) => ({ kind, mediaStreamTrack: {}, attach: () => undefined, detach: () => undefined })
      let [bytes, gone] = [0, false]
      streams.set(nurseryId, () => { gone = true; events.reconnecting() })
      return {
        join: async () => { events.track(track('video')); events.track(track('audio')) },
        leave: () => { clearInterval(renewing); signal.close() },
        startAudio: async () => undefined, setPictureWanted: () => undefined, direct: () => true,
        soundBytes: async () => gone ? bytes : bytes += 1_000, pictureBytes: async () => bytes, microphoneLevel: () => 0.2
      }
    }
  }
})

import { useDirectStreams } from '../composables/useDirectStreams'
import { useFamilyInvites } from '../composables/useFamilyInvites'
import { useNurseries } from '../composables/useNurseries'
import MonitorPage from '../pages/monitor.vue'
import { heardServerTime } from '../utils/sharedMinute'

enableAutoUnmount(afterEach)
vi.setConfig({ testTimeout: 300_000 })

const HOUR = 60 * 60_000
const signingKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
let family: { id: string; displayName: string }[] = []
/** Our server gives this family LiveKit. */
let approved = false
/** iPads that are off. */
let off: string[] = []
/** `database`: what the server needs it for; a look with a pass that still counts doesn't. */
let calls: { at: number; who: string; path: string; database: boolean }[] = []

class Line {
  static all: Line[] = []
  readyState = 1
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  constructor(readonly url: string) {
    Line.all.push(this)
    setTimeout(() => this.say({ type: 'welcome' }), 50)
    // The service ends every line after 12 hours.
    setTimeout(() => { if (this.readyState === 1) { this.readyState = 3; this.onclose?.({ code: 4002 }) } }, 12 * HOUR)
  }
  say(message: unknown) { this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) }) }
  sent: string[] = []
  send(text: string) { if (text === 'ping') setTimeout(() => this.say('pong'), 20); else this.sent.push(JSON.parse(text).type) }
  close() { this.readyState = 3 }
}

const QUARTER = 15 * 60_000
const passEnd = (now: number) => (Math.floor((now - 20_000) / QUARTER) + 1) * QUARTER + 20_000
const answer = async (path: string, init: RequestInit): Promise<unknown> => {
  const headers = new Headers(init.headers)
  const who = /^Device ([^.]+)/.exec(headers.get('authorization') ?? '')?.[1] ?? 'nobody'
  const body = init.body ? JSON.parse(String(init.body)) : {}
  const call = { at: Date.now(), who, path, database: true }
  calls.push(call)
  const nursery = family.find(({ id }) => id === (body.nurseryId ?? who.replace('ipad-', ''))) ?? family[0]!
  const grant = body.fingerprint && signGrant(signingKey, { kind: who === 'phone' ? 'member' : 'nursery', nursery: nursery.id, device: who, fingerprint: body.fingerprint, at: Date.now(), accessEndsAt: null })
  switch (path) {
    case '/media-token': return { ...(approved ? { token: 't', wsUrl: 'wss://livekit.test' } : { homeOnly: true }), role: 'owner', purpose: body.purpose, nursery, nurseryCount: family.length, direct: true }
    case '/connection-ticket': return { enabled: true, url: `wss://service.test/${nursery.id}`, ticket: 'a.b', ...grant, ...(who !== 'phone' && { devices: ['phone'] }) }
    case '/direct-grant': return { enabled: true, ...grant }
    case '/direct-access': return { devices: ['phone'] }
    case '/nurseries': {
      const room = (id: string) => off.includes(id) ? { online: false, lastSeenAt: null, capture: null } : { online: true, lastSeenAt: null, capture: 'ready' }
      const pass = String(passEnd(Date.now()))
      if (Number(headers.get('x-riselight-pass')) > Date.now()) {
        call.database = false
        return { presence: Object.fromEntries(family.map(({ id }) => [id, room(id)])), accessEndsInSeconds: null, pass }
      }
      return { familyName: '', homeNurseryId: family[0]!.id, canManage: true, ...(!approved && { homeOnly: true }), accessEndsInSeconds: null, pass, nurseries: family.map(({ id, displayName }) => ({ id, displayName, ...room(id) })) }
    }
    case '/family-invites': return { role: 'owner', accessExpiresAt: null, invitableRoles: [], canAddOwnDevice: true, nurseries: [], pending: [], invites: [] }
    case '/family-devices': return { devices: [], pending: [] }
    default: throw new Error(`Unexpected call: ${path}`)
  }
}

const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
const counted = () => {
  const times = new Map<string, number>()
  for (const { who, path } of calls) {
    const what = `${who.replace(/-.*/, '')} ${path}`
    times.set(what, (times.get(what) ?? 0) + 1)
  }
  return [...times].map(([what, count]) => `${what}: ${count}`).sort()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2027-01-01T20:07:12Z'))
  heardServerTime(Date.now())
  localStorage.clear()
  useNurseries().forget()
  useFamilyInvites().forget()
  calls = []
  approved = false
  off = []
  Line.all = []
  FakePeer.all = []
  vi.stubGlobal('WebSocket', Line)
  vi.stubGlobal('RTCPeerConnection', class extends FakePeer {
    static generateCertificate = async () => ({})
    createDataChannel() {}
    createOffer = async () => ({ sdp: describeAs(print('AA')) })
  })
  vi.stubGlobal('navigateTo', async () => undefined)
  vi.stubGlobal('MediaStream', class {})
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => Response.json(await answer(path, init)))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** An iPad that is there all day, as the page on it runs it. */
const iPad = async (nurseryId: string) => {
  const credential = { ...phone, deviceId: `ipad-${nurseryId}`, role: 'monitor', monitorId: nurseryId } as never
  const line = () => Line.all.filter(({ readyState }) => readyState === 1).at(-1)!
  const track = (kind: string) => Object.assign(new EventTarget(), { kind }) as MediaStreamTrack
  const streams = useDirectStreams({
    wanted: () => true, inLiveKit: () => false, mayAskAgain: async () => false,
    openMedia: async kind => ({ track: track(kind), shape: async () => undefined, giveBack: () => undefined })
  })
  streams.start(credential, nurseryId)
  await pass(200)
  return {
    streams,
    /** A phone that is streamed to for as long as it stays. */
    watched: async () => {
      const { grant } = signGrant(signingKey, { kind: 'member', nursery: nurseryId, device: 'phone', fingerprint: print('BB'), at: Date.now(), accessEndsAt: null })
      line().say({ type: 'offer', from: 'phone', session: crypto.randomUUID(), sdp: describeAs(print('BB')), grant })
      // Checking the grant is real work, which the made-up clock doesn't hurry.
      await vi.waitFor(async () => { await pass(50); expect(line().sent).toContain('answer') }, { timeout: 5_000 })
      const peer = FakePeer.all.at(-1)!
      peer.connect()
      const here = setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 1_000)
      await pass(2_000)
      expect(streams.phones.value).toEqual(['phone'])
      return () => clearInterval(here)
    }
  }
}
const open = async () => {
  const page = mount(MonitorPage, { global: { stubs: { NuxtLink: true } } })
  await flushPromises()
  for (const video of page.findAll('video')) {
    let frames = 0
    Object.defineProperty(video.element, 'paused', { configurable: true, get: () => false })
    Object.assign(video.element, { getVideoPlaybackQuality: () => ({ totalVideoFrames: ++frames }), play: async () => undefined })
  }
  await pass(10_000)
  return page
}

const both = async (page: Awaited<ReturnType<typeof open>>) => {
  await page.findAll('button').find(button => button.attributes('aria-label') === 'See both rooms')!.trigger('click')
  await pass(20_000)
}
const maya = { id: 'maya', displayName: 'Maya' }
const leo = { id: 'leo', displayName: 'Leo' }
/** The moments the database is asked, by the clock. */
const asked = () => [...new Set(calls.filter(({ database }) => database).map(({ at }) => new Date(at).toISOString().slice(14, 16)))]

describe('what a family without LiveKit costs', () => {
  it('a phone with one room open for hours', async () => {
    family = [maya]
    await open()
    await pass(3 * HOUR)
    expect(counted()).toEqual(['phone /connection-ticket: 1', 'phone /family-invites: 1', 'phone /media-token: 1', 'phone /nurseries: 3'])
  })

  it('a phone with both rooms playing: one look every quarter of an hour, when every device asks', async () => {
    family = [maya, leo]
    const page = await open()
    await both(page)
    expect(page.text()).toContain('Hearing Maya and Leo')
    calls = []
    await pass(3 * HOUR)
    expect(counted()).toEqual(['phone /nurseries: 12'])
    expect(calls.filter(({ path }) => path === '/nurseries').map(({ at }) => new Date(at).toISOString().slice(14, 19))).toEqual(Array(3).fill(['15:30', '30:30', '45:30', '00:30']).flat())
  })

  it('an approved family hears of a new device within a minute, as ever', async () => {
    approved = true
    family = [maya, leo]
    const page = await open()
    for (const two of [false, true]) {
      if (two) {
        await both(page)
        expect(page.text()).toContain('Hearing Maya and Leo')
      }
      calls = []
      await pass(HOUR)
      expect(calls.filter(({ path }) => path === '/nurseries')).toHaveLength(60)
    }
  })

  it('a phone that plays one of two rooms, and says of the other whether it is off', async () => {
    family = [maya, leo]
    const page = await open()
    await pass(20_000)
    expect(page.text()).toContain('Live')
    calls = []
    await pass(HOUR)
    expect(calls.length).toBeLessThanOrEqual(13)
    off = ['leo']
    await pass(5 * 60_000)
    expect(page.get('.nursery-switcher').text()).toMatch(/Leo\s*Off/)
  })

  it('asks every minute again as soon as a room is lost', async () => {
    family = [maya, leo]
    const page = await open()
    await both(page)
    await pass(20 * 60_000)
    calls = []
    lose('leo')
    await pass(5 * 60_000)
    expect(page.text()).toContain('Reconnecting')
    expect(calls.filter(({ path }) => path === '/nurseries').length).toBeGreaterThanOrEqual(4)
  })

  it('an iPad that rests, twice a day, and an hourly question while it is watched', async () => {
    family = [maya]
    const { streams, watched } = await iPad('maya')
    await pass(13 * HOUR)
    expect(counted()).toEqual(['ipad /connection-ticket: 2'])
    calls = []
    const gone = await watched()
    await pass(3 * HOUR)
    expect(streams.phones.value).toEqual(['phone'])
    expect(counted().filter(line => !line.includes('grant') && !line.includes('ticket'))).toEqual(['ipad /direct-access: 3'])
    expect(calls.length).toBeLessThanOrEqual(5)
    gone()
    streams.stop()
  })

  it('opening a room again', async () => {
    family = [maya]
    const before = await open()
    await pass(HOUR)
    before.unmount()
    calls = []
    await open()
    await pass(10 * 60_000)
    expect(counted()).toEqual(['phone /connection-ticket: 1', 'phone /family-invites: 1', 'phone /nurseries: 3'])
    expect(asked()).toHaveLength(1)
  })
})

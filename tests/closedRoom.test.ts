// What LiveKit's answers mean for a room's iPad, through its real SDK: only
// "that room does not exist" means that nobody is in it.
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { plainlyOn, presenceOf } from '../netlify/functions/_lib/presence'

const twirp = (status: number, code: string, msg: string) => () => Response.json({ code, msg }, { status })
const closed = twirp(404, 'not_found', 'requested room does not exist')
const empty = () => Response.json({ participants: [] })
const seen = '2027-01-01T00:00:00.000Z'
const unknown = { online: null, lastSeenAt: seen, capture: null }
const off = { online: false, lastSeenAt: seen, capture: null }

let liveKit: () => Response | Promise<Response>
let service: () => Response
const look = async () => (await presenceOf('family', [{ id: 'nursery', room_name: 'room', camera: { id: 'ipad', seen } }])).get('nursery')!

describe('a room that LiveKit has closed', () => {
  beforeEach(() => {
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')
    for (const [name, value] of Object.entries({
      LIVEKIT_URL: 'wss://livekit.test', LIVEKIT_API_KEY: 'test-key', LIVEKIT_API_SECRET: 'test-secret-that-is-long-enough-for-hmac',
      CONNECTION_SERVICE_URL: 'https://connection.test', CONNECTION_SIGNING_KEY: key, CONNECTION_HOUSEHOLDS: 'family', IDLE_HOUSEHOLDS: 'family'
    })) vi.stubEnv(name, value)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubGlobal('fetch', async (url: string | URL) => new URL(url).host === 'livekit.test' ? liveKit() : service())
    liveKit = closed
    service = () => Response.json({ connectedDevice: 'ipad', asleep: true })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each([['closed', closed], ['empty', empty]])('is resting while the iPad proves that it can be reached (%s)', async (_what, answer) => {
    liveKit = answer
    const presence = await look()
    expect(presence).toMatchObject({ online: true, capture: 'ready', asleep: true })
    expect(plainlyOn(presence)).toBe(true)
  })

  it('never looks fine once the iPad stopped proving it, or another one is there', async () => {
    for (const connectedDevice of [null, 'another']) {
      service = () => Response.json({ connectedDevice, asleep: connectedDevice !== null })
      expect(await look()).toEqual(off)
    }
    service = () => Response.json({ connectedDevice: 'ipad', asleep: false })
    const called = await look()
    expect(called).toMatchObject({ online: true, capture: null, returning: true })
    expect(plainlyOn(called)).toBe(false)
  })

  it('is not known when the connection service gives no answer', async () => {
    service = () => new Response(null, { status: 500 })
    expect(await look()).toEqual(unknown)
  })

  it('is off where iPads never leave LiveKit', async () => {
    vi.stubEnv('IDLE_HOUSEHOLDS', '')
    expect(await look()).toEqual(off)
  })

  // The iPad says it is resting each time: that must not be looked at.
  it.each<[string, () => Response | Promise<Response>]>([
    ['a wrong key', twirp(401, 'unauthenticated', 'invalid API key')],
    ['a key without the right', twirp(403, 'permission_denied', 'permissions denied')],
    ['too many requests', twirp(429, 'resource_exhausted', 'too many requests')],
    ['an error of its own', twirp(500, 'internal', 'internal error')],
    ['being unavailable', twirp(503, 'unavailable', 'no response from servers')],
    ['a 404 for a call it does not know', twirp(404, 'bad_route', 'no handler for path')],
    ['a 404 from something else', () => new Response('404 page not found', { status: 404 })],
    ['no connection', () => Promise.reject(new TypeError('fetch failed'))],
    ['a timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))]
  ])("couldn't be checked after %s", async (_what, answer) => {
    liveKit = answer
    expect(await look()).toEqual(unknown)
  })

  it("couldn't be checked without an answer in time", async () => {
    liveKit = () => new Promise(() => undefined)
    expect(await look()).toEqual(unknown)
  }, 10_000)
})

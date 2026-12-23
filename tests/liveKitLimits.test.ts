// The real LiveKit SDK against a fake network: failing over to another region,
// and finishing before Netlify ends the function.
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useQueryForTests } from '../netlify/functions/_lib/db'
import { closeRooms } from '../netlify/functions/_lib/rooms'
import { expireSitters } from '../netlify/functions/expire-sitters'

const SCHEDULED_LIMIT_MS = 30_000
const DATABASE_SHARE_MS = 4_000

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const never = () => new Promise<Response>(() => undefined)
const after = (ms: number, response: Response) => new Promise<Response>(resolve => { setTimeout(() => resolve(response), ms) })
const network = vi.fn<(url: URL) => Promise<Response>>()

/** Runs to the end on a fake clock; returns the milliseconds it took. */
const timed = async (work: () => Promise<unknown>): Promise<number> => {
  const start = Date.now()
  let done = false
  const running = work().catch(() => undefined).finally(() => { done = true })
  while (!done && Date.now() - start < 120_000) {
    // Signing a token is real work off the clock.
    for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve))
    if (!done) await vi.advanceTimersByTimeAsync(100)
  }
  expect(done).toBe(true)
  await running
  return Date.now() - start
}

beforeEach(() => {
  vi.stubEnv('LIVEKIT_URL', 'wss://nursery.livekit.cloud')
  vi.stubEnv('LIVEKIT_API_KEY', 'key')
  vi.stubEnv('LIVEKIT_API_SECRET', 'secret'.repeat(8))
  vi.stubGlobal('fetch', async (input: URL | string) => network(new URL(input)))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  network.mockReset()
})

afterEach(() => {
  useQueryForTests(null)
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('LiveKit calls', () => {
  it('closes a room through another region when the first one is down', async () => {
    const asked: string[] = []
    network.mockImplementation(async url => {
      if (url.pathname === '/settings/regions') return json({ regions: [{ url: 'https://nursery.other.livekit.cloud' }] })
      asked.push(url.host)
      return url.host === 'nursery.livekit.cloud' ? json({ msg: 'down' }, 503) : json({})
    })
    expect(await closeRooms(['room'])).toBe(true)
    expect(asked).toEqual(['nursery.livekit.cloud', 'nursery.other.livekit.cloud'])
  })

  it.each([
    ['nothing answers', () => never()],
    ['reading is slow and closing never answers', (url: URL) => {
      if (url.pathname.endsWith('/ListRooms')) return after(7_000, json({ rooms: [{ name: 'room' }] }))
      if (url.pathname.endsWith('/ListParticipants')) return after(7_900, json({ participants: [{ identity: `${randomUUID()}:video`, metadata: '{"role":"viewer","accessExpiresAt":"2026-01-01T00:00:00Z"}' }] }))
      return never()
    }]
  ])('leaves the scheduled run time to finish and log when %s', async (_, answer) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.UTC(2026, 11, 22, 9, 1) })
    network.mockImplementation(answer)
    const queries = vi.fn(async (text: string) => text.includes('seen.room, n.id') ? [{ room: 'room', nursery_id: randomUUID() }] : [{ expired: 1 }])
    useQueryForTests(queries as never)
    const took = await timed(() => expireSitters())
    expect(took).toBeLessThanOrEqual(SCHEDULED_LIMIT_MS - DATABASE_SHARE_MS)
    // Access itself ended, and the failure was logged.
    expect(queries).toHaveBeenCalled()
    expect(console.error).toHaveBeenCalled()
  })
})

// @vitest-environment node
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signGrant } from './helpers/signGrant'
import { GRANT_LIFETIME_MS } from '../utils/connectionProtocol'
import { checkGrant, createIdentity, fingerprintOf, serverClock } from '../utils/direct/grant'
import { hasAddress, isHomeAddress, onlyHomeAddresses, staysHome } from '../utils/direct/localNetwork'
import { arrivedOn, createArrival, createTrust, FIRST_HOLD_MS, FORGIVE_MS, LONGEST_HOLD_MS, STALE_MS } from '../utils/direct/soundPath'

const newKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
const fingerprint = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':')
const other = fingerprint.replace(/^00/, 'FF')
const sdp = (print = fingerprint) => `v=0\r\na=fingerprint:sha-256 ${print}\r\n`

describe("a phone's grant after access changed", () => {
  const begin = 1_800_000_000_000
  const setUp = () => {
    vi.useFakeTimers()
    vi.stubGlobal('RTCPeerConnection', class {
      static generateCertificate = async () => ({})
      createDataChannel() {}
      createOffer = async () => ({ sdp: sdp() })
      close() {}
    })
    const key = newKey()
    let at = begin
    const ask = vi.fn(async () => signGrant(key, { kind: 'member', nursery: 'maya', device: 'phone', fingerprint, at: at++, accessEndsAt: null }))
    return { ask, identity: createIdentity(ask) }
  }
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  it('is a new one at once, and never the old one when our server cannot be reached', async () => {
    const { ask, identity } = setUp()
    const first = (await identity.get()).grant
    expect((await identity.get()).grant).toBe(first)
    identity.outdated()
    ask.mockRejectedValueOnce(new TypeError('offline'))
    await expect(identity.get()).rejects.toThrow('offline')
    expect((await identity.get()).grant).not.toBe(first)
    expect(ask).toHaveBeenCalledTimes(3)
  })

  it('can come with another request, which then saves asking', async () => {
    const { ask, identity } = setUp()
    const given = await ask()
    ask.mockClear()
    const ticket = identity.with(async print => ({ enabled: true, ticket: print, ...given }))
    expect((await identity.get()).grant).toBe(given.grant)
    expect(await ticket).toMatchObject({ ticket: fingerprint })
    expect(ask).not.toHaveBeenCalled()
  })

  it('is asked for itself if the other request brings none, and not at all where direct is off', async () => {
    const { ask, identity } = setUp()
    expect(await identity.with(async () => ({ enabled: true }))).toEqual({ enabled: true })
    expect((await identity.get()).grant).toBeTruthy()
    expect(ask).toHaveBeenCalledTimes(1)
    identity.outdated()
    void identity.with(async () => ({ enabled: false }))
    await expect(identity.get()).rejects.toMatchObject({ status: 409 })
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('does not count when it was asked for before the change', async () => {
    const { identity } = setUp()
    const asking = identity.get()
    identity.outdated()
    await expect(asking).rejects.toThrow()
    expect((await identity.get()).grant).toBeTruthy()
  })

  it('is asked for less and less by a phone that is always turned down, until one is accepted', async () => {
    const { ask, identity } = setUp()
    for (let second = 0; second < 60 * 60; second++) {
      await identity.get().then(identity.outdated, () => undefined)
      await vi.advanceTimersByTimeAsync(1_000)
    }
    // Two at once, then after 10, 30, 90, 270 and 300 seconds.
    expect(ask.mock.calls.length).toBeLessThan(18)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await identity.get()
    identity.accepted()
    const before = ask.mock.calls.length
    identity.outdated()
    await identity.get()
    expect(ask).toHaveBeenCalledTimes(before + 1)
  })
})

describe('a grant to stream', () => {
  const key = newKey()
  const at = 1_800_000_000_000
  const claims = { kind: 'member' as const, nursery: 'maya', device: 'phone', fingerprint, at, accessEndsAt: null }
  const { grant, publicKey } = signGrant(key, claims)
  const check = { publicKey, kind: 'member' as const, nursery: 'maya', device: 'phone', sdp: sdp(), now: at + 1000 }

  it('holds for the phone, nursery and certificate it names', async () => {
    expect(await checkGrant(grant, check)).toMatchObject({ device: 'phone', exp: at + GRANT_LIFETIME_MS })
    expect(await checkGrant(grant, { ...check, sdp: undefined, fingerprint })).not.toBeNull()
  })

  it.each([
    ['another nursery', { nursery: 'leo' }],
    ['another phone', { device: 'someone' }],
    ['another certificate', { sdp: sdp(other) }],
    ['two certificates', { sdp: sdp() + sdp(other) }],
    ['no certificate', { sdp: 'v=0\r\n' }],
    ['a renewal for another certificate', { sdp: undefined, fingerprint: other }],
    ["an iPad's", { kind: 'nursery' as const }],
    ['the moment it ends', { now: at + GRANT_LIFETIME_MS }],
    ['another signer', { publicKey: signGrant(newKey(), claims).publicKey }]
  ])('does not hold for %s', async (_, change) => {
    expect(await checkGrant(grant, { ...check, ...change })).toBeNull()
  })

  it('does not hold once changed, or when it is not one', async () => {
    const [payload, signature] = grant.split('.')
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString()), device: 'phone2' })).toString('base64url')
    for (const text of [`${forged}.${signature}`, payload, `${grant}.x`, '', null, 5, 'a.b']) {
      expect(await checkGrant(text, { ...check, device: undefined })).toBeNull()
    }
  })

  it('does not hold for longer than 12 hours, even signed by our server', async () => {
    const lasting = (ms: number) => {
      const payload = Buffer.from(JSON.stringify({ aud: 'stream', kind: 'member', nursery: 'maya', device: 'phone', fingerprint, at, exp: at + ms })).toString('base64url')
      const signature = sign('sha256', Buffer.from(payload), { key: createPrivateKey({ key: Buffer.from(key, 'base64url'), format: 'der', type: 'pkcs8' }), dsaEncoding: 'ieee-p1363' }).toString('base64url')
      return `${payload}.${signature}`
    }
    expect(await checkGrant(lasting(12 * 60 * 60_000), check)).not.toBeNull()
    expect(await checkGrant(lasting(12 * 60 * 60_000 + 1), check)).toBeNull()
  })

  it("ends with a sitter's access", async () => {
    const ends = new Date(at + 60_000)
    const sitter = signGrant(key, { ...claims, accessEndsAt: ends.toISOString() })
    expect((await checkGrant(sitter.grant, check))?.exp).toBe(ends.getTime())
    expect(await checkGrant(sitter.grant, { ...check, now: ends.getTime() })).toBeNull()
    expect(await checkGrant(grant, { ...check, now: at + GRANT_LIFETIME_MS - 1 })).not.toBeNull()
  })

  it('holds on an iPad whose own last word from our server is a little older', async () => {
    expect(await checkGrant(grant, { ...check, now: at - 5_000 })).not.toBeNull()
  })

  it('holds only for its own connection, when it names one', async () => {
    const payload = Buffer.from(JSON.stringify({ aud: 'stream', ...claims, session: 'one', exp: at + 1000_000 })).toString('base64url')
    const privateKey = createPrivateKey({ key: Buffer.from(key, 'base64url'), format: 'der', type: 'pkcs8' })
    const named = `${payload}.${sign('sha256', Buffer.from(payload), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
    expect(await checkGrant(named, { ...check, session: 'one' })).not.toBeNull()
    expect(await checkGrant(named, { ...check, session: 'two' })).toBeNull()
    expect(await checkGrant(named, check)).toBeNull()
  })

  it("reads our server's time from whichever clock has moved more", () => {
    vi.useFakeTimers()
    try {
      const now = serverClock(at)
      vi.advanceTimersByTime(1000)
      expect(now()).toBe(at + 1000)
      vi.setSystemTime(Date.now() - 3_600_000)
      expect(now()).toBe(at + 1000)
      vi.setSystemTime(Date.now() + 7_200_000)
      expect(now()).toBeGreaterThan(at + 3_600_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads one fingerprint, however often it is repeated', () => {
    expect(fingerprintOf(sdp() + sdp().toLowerCase())).toBe(fingerprint)
  })
})

describe('staying on the home network', () => {
  it.each(['10.0.0.4', '192.168.1.20', '172.16.0.1', '172.31.9.9', '169.254.3.4', 'fd12:3456::1', 'fe80::1', '0a1b2c3d-1111-2222-3333-444455556666.local'])('%s is home', address => {
    expect(isHomeAddress(address)).toBe(true)
  })
  it.each(['8.8.8.8', '172.32.0.1', '100.64.0.9', '192.169.1.1', '2600:1700::5', 'example.com', '10.evil.com', 'a.b.local', ''])('%s is not', address => {
    expect(isHomeAddress(address)).toBe(false)
  })

  it('leaves only home addresses in a description, and mentions no other', () => {
    const line = (address: string, type = 'host') => `a=candidate:1 1 udp 2113937151 ${address} 50000 typ ${type}`
    const cleaned = onlyHomeAddresses([
      'v=0', 'c=IN IP4 203.0.113.7', 'a=rtcp:50000 IN IP4 203.0.113.7',
      line('192.168.1.20'), line('203.0.113.7'), line('2600:1700::5'), line('192.168.1.1', 'srflx'), line('192.168.1.1', 'relay'), ''
    ].join('\r\n'))
    expect(cleaned.match(/a=candidate/g)).toHaveLength(1)
    expect(cleaned).toContain('192.168.1.20')
    expect(cleaned).not.toMatch(/203\.0|2600/)
    expect(hasAddress(cleaned)).toBe(true)
    expect(hasAddress(onlyHomeAddresses(`v=0\r\n${line('203.0.113.7')}\r\n`))).toBe(false)
  })

  it('accepts a public route only within one IPv6 network', () => {
    expect(staysHome('192.168.1.2', '192.168.1.3')).toBe(true)
    expect(staysHome(undefined, undefined)).toBe(true)
    expect(staysHome('2600:1700:1:2::5', '2600:1700:1:2:aaaa::9')).toBe(true)
    expect(staysHome('2600:1700:1:2::5', '2600:1700:1:3::9')).toBe(false)
    expect(staysHome('192.168.1.2', '203.0.113.7')).toBe(false)
    expect(staysHome(undefined, '2600:1700:1:2::5')).toBe(false)
  })
})

describe('sound that really arrives', () => {
  let arrival: ReturnType<typeof createArrival>
  beforeEach(() => { arrival = createArrival() })
  const run = (from: number, to: number, totals: (at: number) => { packets: number; samples: number | null }) => {
    for (let at = from; at <= to; at += 100) arrival.record(at, totals(at))
  }

  it('is fresh while it arrives, and stale within half a second of stopping', () => {
    run(0, 6000, at => ({ packets: at / 20, samples: at * 48 }))
    expect(arrival.steadyFor(6000)).toBe(5900)
    run(6100, 6400, () => ({ packets: 300, samples: 6000 * 48 }))
    expect(arrival.fresh(6000 + STALE_MS)).toBe(true)
    expect(arrival.fresh(6000 + STALE_MS + 1)).toBe(false)
    expect(arrival.steadyFor(6500)).toBe(0)
  })

  it('is not proven by packets that decode to nothing, or by samples made up without packets', () => {
    run(0, 2000, at => ({ packets: at / 20, samples: 0 }))
    expect(arrival.fresh(2000)).toBe(false)
    run(2100, 4000, at => ({ packets: 100, samples: at * 48 }))
    expect(arrival.fresh(4000)).toBe(false)
  })

  it('does not count the sound a browser makes up for a dead stream', async () => {
    const receiver = { getStats: async () => new Map([['a', { type: 'inbound-rtp', packetsReceived: 9, totalSamplesReceived: 5_000, concealedSamples: 4_000 }]]) }
    expect(await arrivedOn(receiver as never)).toEqual({ packets: 9, samples: 1_000 })
  })

  it('is not disproven by one late answer', () => {
    run(0, 1000, at => ({ packets: at / 20, samples: null }))
    arrival.record(1100, null)
    arrival.record(1200, { packets: 60, samples: null })
    expect(arrival.steadyFor(1200)).toBe(1100)
  })
})

it('trusts direct at once, then for longer waits each time it fails, until it has behaved', () => {
  const trust = createTrust()
  expect(trust.hold()).toBe(0)
  const holds = Array.from({ length: 7 }, () => { trust.started(0); trust.failed(); return trust.hold() })
  expect(holds.slice(0, 3)).toEqual([FIRST_HOLD_MS, 3 * FIRST_HOLD_MS, 9 * FIRST_HOLD_MS])
  expect(holds.at(-1)).toBe(LONGEST_HOLD_MS)
  trust.started(0)
  trust.settle(FORGIVE_MS - 1)
  expect(trust.hold()).toBe(LONGEST_HOLD_MS)
  trust.settle(FORGIVE_MS)
  expect(trust.hold()).toBe(0)
})

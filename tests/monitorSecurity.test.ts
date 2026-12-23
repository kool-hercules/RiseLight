import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceCredential } from '../types/monitor'
import { parsePairingPayload, randomSecret } from '../utils/monitorSecurity'
import { configureMonitorApi, createPairingInvite, getMediaToken, revokeFamilyDevice } from '../utils/monitorApi'

const credential: DeviceCredential = {
  deviceId: '58dbf5d2-4516-4fad-bbd3-86cfa8e8540d',
  secret: 'a'.repeat(43),
  role: 'owner',
  monitorId: 'f4c74ad4-f57e-4b63-9fa6-123da468c93d',
  householdId: '733efcd5-40cc-445a-b28f-c1d717b48e99',
  displayName: 'Parent iPhone'
}

afterEach(() => vi.unstubAllGlobals())

describe('monitor pairing security', () => {
  it('generates 256-bit URL-safe secrets', () => {
    const first = randomSecret()
    const second = randomSecret()
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(second).not.toBe(first)
  })

  it('accepts only RiseLight pairing payloads with high-entropy invitations', () => {
    const invite = 'a'.repeat(43)
    expect(parsePairingPayload(`riselight://pair?invite=${invite}`)).toBe(invite)
    expect(parsePairingPayload(invite)).toBe(invite)
    expect(parsePairingPayload('123456')).toBeNull()
    expect(parsePairingPayload(`https://example.com/?invite=${invite}`)).toBeNull()
    expect(parsePairingPayload(`https://riselight.netlify.app/monitor/?invite=${invite}`)).toBe(invite)
    expect(parsePairingPayload(`https://riselight.netlify.app/monitor?invite=${invite}`)).toBe(invite)
    expect(parsePairingPayload(`https://riselight.netlify.app/monitor/?invite=short`)).toBeNull()
    expect(parsePairingPayload(`javascript:alert(1)//monitor?invite=${invite}`)).toBeNull()
  })
})

describe('monitor API client', () => {
  it('authenticates privileged requests without placing secrets in URLs', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      invite: 'b'.repeat(43), qrPayload: 'riselight://pair', expiresAt: new Date().toISOString()
    }), { status: 201, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    await createPairingInvite(credential)
    const [url, options] = fetchMock.mock.calls[0]
    expect(url).toBe('/pairing-invites')
    expect(String(url)).not.toContain(credential.secret)
    expect(new Headers(options.headers).get('authorization')).toBe(`Device ${credential.deviceId}.${credential.secret}`)
    // Lets the server tell when clients that predate family access are gone.
    expect(new Headers(options.headers).get('x-riselight-client')).toBe('riselight-web; api=1')
  })

  it('uses role-scoped token and revocation endpoints', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt', wsUrl: 'wss://livekit', roomName: 'room', role: 'owner' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ revoked: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await getMediaToken(credential)
    await revokeFamilyDevice('8f6308bf-0e10-4d94-8fa9-3857f41b5147', credential)
    expect(fetchMock.mock.calls[0][0]).toBe('/media-token')
    expect(fetchMock.mock.calls[1][0]).toBe('/family-devices/8f6308bf-0e10-4d94-8fa9-3857f41b5147')
    expect(fetchMock.mock.calls[1][1].method).toBe('DELETE')
  })

  it('sends requests to the configured monitor service for native builds', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ revoked: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    configureMonitorApi('https://riselight.example/')
    try {
      await revokeFamilyDevice('8f6308bf-0e10-4d94-8fa9-3857f41b5147', credential)
      expect(fetchMock.mock.calls[0][0]).toBe('https://riselight.example/family-devices/8f6308bf-0e10-4d94-8fa9-3857f41b5147')
    } finally {
      configureMonitorApi('')
    }
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useQueryForTests, type Query } from '../netlify/functions/_lib/db'
import { authenticate } from '../netlify/functions/_lib/server'
import { endpoint, json } from '../netlify/functions/_lib/http'

const deviceId = '7837fa47-f652-44dd-8347-9b94a192692a'
const secret = 'a'.repeat(43)
const row = (role: string) => ({
  id: deviceId,
  household_id: 'household',
  monitor_id: 'monitor',
  member_id: 'member',
  display_name: 'Parent iPhone',
  role,
  room_name: 'private-room'
})

describe('device authentication', () => {
  const query = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.CREDENTIAL_PEPPER = 'test-pepper-with-enough-entropy'
    useQueryForTests(query as unknown as Query)
  })
  afterEach(() => useQueryForTests(null))

  it('rejects a request without a device credential before querying storage', async () => {
    await expect(authenticate(new Request('https://riselight.test'))).rejects.toMatchObject({ status: 401 })
    expect(query).not.toHaveBeenCalled()
  })

  it('rejects a malformed device ID before querying storage', async () => {
    await expect(authenticate(new Request('https://riselight.test', {
      headers: { authorization: `Device ${'-'.repeat(36)}.${secret}` }
    }))).rejects.toMatchObject({ status: 401 })
    expect(query).not.toHaveBeenCalled()
  })

  it('looks the device up by hashed secret, never the secret itself, and requires it to be active', async () => {
    query.mockResolvedValue([row('owner')])
    const result = await authenticate(new Request('https://riselight.test', {
      headers: { authorization: `Device ${deviceId}.${secret}` }
    }), ['owner'])

    expect(result.role).toBe('owner')
    const [text, params] = query.mock.calls[0] as [string, string[]]
    expect(text).toContain('revoked_at is null')
    expect(text).toContain('last_seen_at = now()')
    expect(params[0]).toBe(deviceId)
    expect(params[1]).toMatch(/^[a-f0-9]{64}$/)
    expect(params.join()).not.toContain(secret)
  })

  it('fails closed when no active device matches', async () => {
    query.mockResolvedValue([])
    await expect(authenticate(new Request('https://riselight.test', {
      headers: { authorization: `Device ${deviceId}.${secret}` }
    }))).rejects.toMatchObject({ status: 401 })
  })

  it('enforces endpoint roles after credential validation', async () => {
    query.mockResolvedValue([row('viewer')])
    await expect(authenticate(new Request('https://riselight.test', {
      headers: { authorization: `Device ${deviceId}.${secret}` }
    }), ['owner'])).rejects.toMatchObject({ status: 403 })
  })
})

describe('cross-origin access for the native apps', () => {
  const handler = endpoint(async () => json({ ok: true }))
  const context = {} as never

  it('answers the native app preflight with the headers the monitor API needs', async () => {
    const response = await handler(new Request('https://riselight.test/media-token', {
      method: 'OPTIONS', headers: { origin: 'capacitor://localhost' }
    }), context)
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('capacitor://localhost')
    expect(response.headers.get('access-control-allow-headers')).toContain('authorization')
    expect(response.headers.get('access-control-allow-headers')).toContain('x-pairing-device-secret')
  })

  it('allows the native origin on real responses', async () => {
    const response = await handler(new Request('https://riselight.test/media-token', {
      method: 'POST', headers: { origin: 'capacitor://localhost' }
    }), context)
    expect(response.headers.get('access-control-allow-origin')).toBe('capacitor://localhost')
  })

  it('never grants other websites cross-origin access', async () => {
    const response = await handler(new Request('https://riselight.test/media-token', {
      method: 'OPTIONS', headers: { origin: 'https://evil.example' }
    }), context)
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
    expect(response.headers.get('access-control-allow-headers')).toBeNull()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useQueryForTests, type Query } from '../netlify/functions/_lib/db'
import { authenticate } from '../netlify/functions/_lib/server'
import { endpoint, json } from '../netlify/functions/_lib/http'
import { PASS_HEADER } from '../netlify/functions/_lib/nurseryPass'

const deviceId = '7837fa47-f652-44dd-8347-9b94a192692a'
const secret = 'a'.repeat(43)
const row = (accessRole: string | null) => ({
  id: deviceId,
  household_id: 'household',
  monitor_id: 'monitor',
  member_id: accessRole ? 'member' : null,
  display_name: 'Parent iPhone',
  kind: accessRole ? 'member' : 'nursery',
  room_name: 'private-room',
  household_display_name: 'Our family',
  member_display_name: accessRole ? 'Parent' : null,
  access_role: accessRole,
  access_expires_at: null
})
const request = (headers: Record<string, string> = {}) => new Request('https://riselight.test', {
  headers: { authorization: `Device ${deviceId}.${secret}`, ...headers }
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
    const result = await authenticate(request(), 'request.decide')

    expect(result.device.role).toBe('owner')
    expect(result.member).toEqual(expect.objectContaining({ id: 'member', access_role: 'owner' }))
    expect(result.actor).toEqual({ kind: 'member', memberId: 'member', role: 'owner' })
    const [text, params] = query.mock.calls[0] as [string, unknown[]]
    expect(text).toContain('revoked_at is null')
    expect(text).toContain('removed_at is null')
    expect(text).toContain('access_expires_at > now()')
    expect(text).toContain('deleted_at is null')
    expect(text).toContain('last_seen_at = now()')
    expect(params[0]).toBe(deviceId)
    expect(params[1]).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)])
    expect(params.join()).not.toContain(secret)
  })

  it('fails closed when no active device matches', async () => {
    query.mockResolvedValue([])
    await expect(authenticate(new Request('https://riselight.test', {
      headers: { authorization: `Device ${deviceId}.${secret}` }
    }))).rejects.toMatchObject({ status: 401 })
  })

  it('enforces the permission table after credential validation', async () => {
    query.mockResolvedValue([row('caregiver')])
    await expect(authenticate(request(), 'invite.pairing_code')).rejects.toMatchObject({ status: 403 })
    query.mockResolvedValue([row('admin')])
    await expect(authenticate(request(), 'invite.pairing_code')).resolves.toMatchObject({ device: { role: 'owner' } })
  })

  it('reports the nursery device with the legacy monitor role and no member', async () => {
    query.mockResolvedValue([row(null)])
    const result = await authenticate(request(), 'request.decide')
    expect(result.device).toEqual(expect.objectContaining({ kind: 'nursery', role: 'monitor' }))
    expect(result.member).toBeNull()
  })

  it('never treats a member device missing its member data as the nursery', async () => {
    for (const broken of [
      { ...row('owner'), member_id: null },
      { ...row('owner'), access_role: null },
      { ...row(null), kind: 'member' },
      { ...row(null), kind: 'unknown' }
    ]) {
      query.mockResolvedValueOnce([broken])
      await expect(authenticate(request())).rejects.toMatchObject({ status: 401 })
      query.mockResolvedValueOnce([broken])
      await expect(authenticate(request(), 'request.decide')).rejects.toMatchObject({ status: 401 })
    }
  })

  it('gives a nursery device the nursery actor even if member columns are present', async () => {
    query.mockResolvedValue([{ ...row('owner'), kind: 'nursery' }])
    const result = await authenticate(request())
    expect(result.actor).toEqual({ kind: 'nursery' })
    expect(result.member).toBeNull()
    expect(result.device.role).toBe('monitor')
  })

  it('records a well-formed client version and ignores a malformed one', async () => {
    query.mockResolvedValue([row('owner')])
    await authenticate(request({ 'x-riselight-client': 'riselight-ios; api=1' }))
    await authenticate(request({ 'x-riselight-client': '<script>' }))
    await authenticate(request())
    expect(query.mock.calls.map(call => (call[1] as unknown[])[2])).toEqual(['riselight-ios; api=1', null, null])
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
    expect(response.headers.get('access-control-allow-headers')).toContain('x-riselight-client')
    expect(response.headers.get('access-control-allow-headers')).toContain(PASS_HEADER)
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

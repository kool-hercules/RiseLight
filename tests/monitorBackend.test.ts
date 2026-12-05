import { beforeEach, describe, expect, it, vi } from 'vitest'

const server = vi.hoisted(() => ({
  authenticate: vi.fn(),
  enforceRateLimit: vi.fn(async () => undefined),
  liveKitConfig: vi.fn(() => ({
    url: 'wss://riselight-test.livekit.cloud',
    apiKey: 'test-api-key',
    apiSecret: 'test-api-secret-that-is-long-enough'
  }))
}))

vi.mock('../netlify/functions/_lib/server', () => server)

import mediaToken from '../netlify/functions/media-token'

const context = { ip: '127.0.0.1' } as never

const claims = (token: string): Record<string, unknown> => {
  const encoded = token.split('.')[1]
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>
}

describe('monitor media token endpoint', () => {
  beforeEach(() => vi.clearAllMocks())

  it('allows the nursery to publish but never subscribe', async () => {
    server.authenticate.mockResolvedValue({
      id: '8c020d16-a16c-4dc8-8f27-cc6b9157f77c',
      display_name: 'Nursery',
      role: 'monitor',
      room_name: 'private-room'
    })

    const response = await mediaToken(new Request('https://riselight.test/media-token', { method: 'POST' }), context)
    expect(response.status).toBe(200)
    const body = await response.json() as { token: string }
    expect(claims(body.token).video).toMatchObject({
      room: 'private-room', roomJoin: true, canPublish: true, canSubscribe: false
    })
  })

  it.each(['owner', 'viewer'])('allows a %s device to subscribe but never publish', async role => {
    server.authenticate.mockResolvedValue({
      id: '7837fa47-f652-44dd-8347-9b94a192692a',
      display_name: 'Parent phone',
      role,
      room_name: 'private-room'
    })

    const response = await mediaToken(new Request('https://riselight.test/media-token', { method: 'POST' }), context)
    expect(response.status).toBe(200)
    const body = await response.json() as { token: string }
    expect(claims(body.token).video).toMatchObject({
      room: 'private-room', roomJoin: true, canPublish: false, canSubscribe: true
    })
  })

  it('rejects requests that are not POST before issuing credentials', async () => {
    const response = await mediaToken(new Request('https://riselight.test/media-token'), context)
    expect(response.status).toBe(405)
    expect(server.authenticate).not.toHaveBeenCalled()
  })
})

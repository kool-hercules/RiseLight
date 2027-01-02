import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const server = vi.hoisted(() => ({
  authenticate: vi.fn(),
  enforceRateLimit: vi.fn(async () => undefined),
  liveKitConfig: vi.fn(() => ({
    url: 'wss://riselight-test.livekit.cloud',
    apiKey: 'test-api-key',
    apiSecret: 'test-api-secret-that-is-long-enough'
  }))
}))

vi.mock('../netlify/functions/_lib/server', () => ({ ...server, clientVersion: (request: Request) => request.headers.get('x-riselight-client'), isUuid: (value: unknown) => typeof value === 'string' }))
// Which nurseries a caller may open is covered on Postgres (nurseriesDatabase.test.ts).
vi.mock('../netlify/functions/_lib/nurseries', () => ({
  requireNursery: vi.fn(async () => ({ id: 'nursery', display_name: 'Nursery', room_name: 'private-room', nursery_count: 1 }))
}))

const notices = vi.hoisted(() => ({ noticesFor: vi.fn(async (): Promise<object> => ({})), noticesOn: vi.fn(() => false) }))
vi.mock('../netlify/functions/_lib/notices', async original => ({ ...await original<object>(), ...notices }))

import mediaToken from '../netlify/functions/media-token'

const context = { ip: '127.0.0.1' } as never
// authenticate() resolves to the device plus who is acting; media-token only reads the device.
const auth = (device: Record<string, unknown>) => ({ device, member: null, household: { id: 'household', display_name: 'Our family' }, actor: { kind: 'nursery' } })

const claims = (token: string): Record<string, unknown> => {
  const encoded = token.split('.')[1]
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>
}

describe('monitor media token endpoint', () => {
  beforeEach(() => vi.clearAllMocks())

  it('allows the nursery to publish but never subscribe', async () => {
    server.authenticate.mockResolvedValue(auth({
      id: '8c020d16-a16c-4dc8-8f27-cc6b9157f77c',
      display_name: 'Nursery',
      kind: 'nursery',
      role: 'monitor',
      room_name: 'private-room'
    }))

    const response = await mediaToken(new Request('https://riselight.test/media-token', { method: 'POST' }), context)
    expect(response.status).toBe(200)
    const body = await response.json() as { token: string }
    expect(claims(body.token).video).toMatchObject({
      room: 'private-room', roomJoin: true, canPublish: true, canSubscribe: false
    })
  })

  it.each(['owner', 'viewer'])('allows a %s device to subscribe but never publish', async role => {
    server.authenticate.mockResolvedValue(auth({
      id: '7837fa47-f652-44dd-8347-9b94a192692a',
      display_name: 'Parent phone',
      kind: 'member',
      role,
      room_name: 'private-room'
    }))

    const response = await mediaToken(new Request('https://riselight.test/media-token', { method: 'POST' }), context)
    expect(response.status).toBe(200)
    const body = await response.json() as { token: string }
    expect(claims(body.token).video).toMatchObject({
      room: 'private-room', roomJoin: true, canPublish: false, canSubscribe: true
    })
  })

  const parentDevice = {
    id: '7837fa47-f652-44dd-8347-9b94a192692a',
    display_name: 'Parent iPhone',
    kind: 'member',
    role: 'owner',
    room_name: 'private-room'
  }
  const parent = auth(parentDevice)
  const requestToken = (body?: string) => mediaToken(new Request('https://riselight.test/media-token', {
    method: 'POST', body, headers: body === undefined ? {} : { 'content-type': 'application/json' }
  }), context)

  it.each(['audio', 'video'] as const)('scopes the LiveKit identity to the %s connection', async purpose => {
    server.authenticate.mockResolvedValue(parent)
    const response = await requestToken(JSON.stringify({ purpose }))
    expect(response.status).toBe(200)
    const body = await response.json() as { token: string; purpose: string }
    expect(body.purpose).toBe(purpose)
    expect(claims(body.token).sub).toBe(`${parentDevice.id}:${purpose}`)
  })

  it.each([undefined, '', '{}'])('treats a request without a purpose (%j) as the video connection', async body => {
    server.authenticate.mockResolvedValue(parent)
    const response = await requestToken(body)
    expect(response.status).toBe(200)
    expect(claims((await response.json() as { token: string }).token).sub).toBe(`${parentDevice.id}:video`)
  })

  it.each(['{"purpose":"screen"}', '{"purpose":7}', 'not json'])('rejects an unknown purpose (%s) without issuing a token', async body => {
    server.authenticate.mockResolvedValue(parent)
    const response = await requestToken(body)
    expect(response.status).toBe(400)
    expect(await response.json()).not.toHaveProperty('token')
  })

  describe('talking to the room', () => {
    const household_id = '3d0c1c6e-6f0e-4d53-8a0f-0b1c5a4d2e11'
    const phone = { ...auth({ ...parentDevice, household_id }), actor: { kind: 'member', memberId: 'm', role: 'sitter' } }
    const iPad = auth({ ...parentDevice, household_id, kind: 'nursery', role: 'monitor' })
    const answer = async (who: unknown, purpose?: string) => {
      server.authenticate.mockResolvedValue(who)
      const response = await requestToken(JSON.stringify({ purpose }))
      return { status: response.status, body: await response.json() as { token: string; talk?: boolean } }
    }
    afterEach(() => vi.unstubAllEnvs())

    it.each([undefined, '', '7b0c1c6e-6f0e-4d53-8a0f-0b1c5a4d2e11'])('is off for a family that is not listed (%j): every token is as before', async listed => {
      vi.stubEnv('TALK_HOUSEHOLDS', listed)
      const refused = await answer(phone, 'talk')
      expect(refused.status).toBe(409)
      expect(refused.body).not.toHaveProperty('token')
      for (const [who, canSubscribe] of [[phone, true], [iPad, false]] as const) {
        const { body } = await answer(who)
        expect(body).not.toHaveProperty('talk')
        expect(claims(body.token).video).toMatchObject({ canSubscribe })
      }
    })

    it('gives a phone a connection that may only send its microphone', async () => {
      vi.stubEnv('TALK_HOUSEHOLDS', household_id.toUpperCase())
      const { status, body } = await answer(phone, 'talk')
      expect(status).toBe(200)
      expect(claims(body.token).sub).toBe(`${parentDevice.id}:talk`)
      expect(claims(body.token).video).toEqual({
        roomJoin: true, room: 'private-room', canPublish: true, canPublishSources: ['microphone'],
        canPublishData: false, canUpdateOwnMetadata: false, canSubscribe: false
      })
    })

    it('leaves the connection a phone watches on unable to send, and lets the iPad receive', async () => {
      vi.stubEnv('TALK_HOUSEHOLDS', household_id)
      const watching = await answer(phone)
      expect(watching.body.talk).toBe(true)
      expect(claims(watching.body.token).video).toMatchObject({ canPublish: false, canSubscribe: true })
      const nursery = await answer(iPad)
      expect(nursery.body.talk).toBe(true)
      expect(claims(nursery.body.token).video).toMatchObject({ canPublish: true, canSubscribe: true })
      expect((await answer(iPad, 'talk')).status).toBe(409)
    })

    it('limits talking and watching apart, so that much talking never costs the watching', async () => {
      vi.stubEnv('TALK_HOUSEHOLDS', household_id)
      const { HttpError } = await import('../netlify/functions/_lib/http')
      server.enforceRateLimit.mockImplementation((async (key: string) => { if (key.startsWith('talk:')) throw new HttpError(429, 'Too many') }) as never)
      try {
        expect((await answer(phone, 'talk')).status).toBe(429)
        expect((await answer(phone)).status).toBe(200)
        expect(server.enforceRateLimit.mock.calls.map(([key]: unknown[]) => key)).toEqual(
          ['talk', 'media'].map(kind => `${kind}:${parentDevice.id}:127.0.0.1`))
      } finally {
        server.enforceRateLimit.mockImplementation(async () => undefined)
      }
    })

    it('tells an iPad that asks again whether it is still on, without direct streaming too', async () => {
      const { default: directAccess } = await import('../netlify/functions/direct-access')
      server.authenticate.mockResolvedValue(iPad)
      const ask = async () => (await directAccess(new Request('https://riselight.test/direct-access'), context)).json()
      expect(await ask()).toEqual({ devices: [] })
      vi.stubEnv('TALK_HOUSEHOLDS', household_id)
      expect(await ask()).toEqual({ devices: [], talk: true })
    })
  })

  it.each([['{}', false], ['{"followsChoices":"yes"}', false], ['{"followsChoices":true}', true], ['{"reportsTrouble":true}', false], [undefined, false]])('asks only a page that says it follows later choices, and none from before that (%j)', async (body, can) => {
    server.authenticate.mockResolvedValue(parent)
    expect((await requestToken(body)).status).toBe(200)
    expect(notices.noticesFor.mock.calls).toEqual([[parentDevice, can]])
  })

  it('still gives the token when it is not known what phones chose, and says so apart', async () => {
    server.authenticate.mockResolvedValue(parent)
    notices.noticesFor.mockResolvedValueOnce({ noticesUnknown: true })
    const body = await (await requestToken()).json() as object
    expect(body).toMatchObject({ token: expect.any(String), noticesUnknown: true })
    expect(body).not.toHaveProperty('notices')
  })

  it.each(['sound', 'sound and movement', null])('gives on what phones chose (%s), and says nothing where that is nothing', async choice => {
    server.authenticate.mockResolvedValue(parent)
    notices.noticesFor.mockResolvedValueOnce(choice ? { notices: choice, noticesAskInMs: 5 } : {})
    const body = await (await requestToken()).json() as object
    if (choice) expect(body).toMatchObject({ notices: choice, noticesAskInMs: 5 })
    else expect(body).not.toHaveProperty('notices')
  })

  it.each([['riselight-ios; api=2', true, true], ['riselight-web; api=2', true, false], ['riselight-ios; api=2', false, false]])('offers alerts only in the iPhone app, and only where they are on (%s, %s)', async (client, on, offers) => {
    server.authenticate.mockResolvedValue(parent)
    notices.noticesOn.mockReset().mockReturnValue(on)
    const response = await mediaToken(new Request('https://riselight.test/media-token', { method: 'POST', body: '{}', headers: { 'x-riselight-client': client } }), context)
    expect('alerts' in (await response.json() as object)).toBe(offers)
  })

  describe('sending data in the room', () => {
    const household = '1b0c3e52-3c61-4a8e-9f0e-3f6b1c2d4e5f'
    const token = async (who: { kind: string; role?: string }, purpose = 'video') => {
      server.authenticate.mockResolvedValue({ ...auth({ ...parentDevice, kind: who.kind, household_id: household }), actor: who })
      return claims((await (await requestToken(JSON.stringify({ purpose }))).json() as { token: string }).token).video as { canPublish: boolean; canPublishData: boolean }
    }
    afterEach(() => vi.unstubAllEnvs())

    it('is for the nursery alone while the family isn’t listed', async () => {
      for (const listed of [undefined, '', 'another-family']) {
        vi.stubEnv('CONTROL_HOUSEHOLDS', listed)
        for (const role of ['owner', 'admin', 'caregiver', 'sitter']) expect(await token({ kind: 'member', role })).toMatchObject({ canPublishData: false })
        expect(await token({ kind: 'nursery' })).toMatchObject({ canPublishData: true })
      }
    })

    it('is for phones that may control the room, on their picture’s connection only, and never sound or picture', async () => {
      vi.stubEnv('CONTROL_HOUSEHOLDS', `other, ${household}`)
      for (const role of ['owner', 'admin', 'caregiver']) {
        expect(await token({ kind: 'member', role })).toMatchObject({ canPublishData: true, canPublish: false })
        expect(await token({ kind: 'member', role }, 'audio')).toMatchObject({ canPublishData: false })
      }
      expect(await token({ kind: 'member', role: 'sitter' })).toMatchObject({ canPublishData: false })
    })

    it('is not for the connection somebody talks on, whatever they may control', async () => {
      vi.stubEnv('CONTROL_HOUSEHOLDS', household)
      vi.stubEnv('TALK_HOUSEHOLDS', household)
      expect(await token({ kind: 'member', role: 'owner' })).toMatchObject({ canPublishData: true, canPublish: false, canSubscribe: true })
      expect(await token({ kind: 'member', role: 'owner' }, 'talk')).toMatchObject({ canPublishData: false, canPublish: true, canPublishSources: ['microphone'], canSubscribe: false })
    })
  })

  it('turns away an unauthenticated caller before reading its body', async () => {
    const { HttpError } = await import('../netlify/functions/_lib/http')
    server.authenticate.mockRejectedValue(new HttpError(401, 'Device authorization required'))
    const response = await requestToken('not json')
    expect(response.status).toBe(401)
  })

  it('rejects requests that are not POST before issuing credentials', async () => {
    const response = await mediaToken(new Request('https://riselight.test/media-token'), context)
    expect(response.status).toBe(405)
    expect(server.authenticate).not.toHaveBeenCalled()
  })
})

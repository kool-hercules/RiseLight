import { afterEach, expect, it, vi } from 'vitest'

const room = vi.hoisted(() => ({ attributes: null as Record<string, string> | null, away: undefined as object | undefined }))
vi.mock('../netlify/functions/_lib/server', () => ({
  isUuid: () => true,
  roomService: () => ({ listParticipants: async () => room.attributes ? [{ identity: 'ipad', metadata: '{"role":"monitor"}', joinedAt: 0, attributes: room.attributes }] : [] })
}))
vi.mock('../netlify/functions/_lib/connection', () => ({ outsideLiveKit: async () => new Map(room.away ? [['n', room.away]] : []) }))

import { useQueryForTests, type Query } from '../netlify/functions/_lib/db'
import { nurseryPresence } from '../netlify/functions/_lib/presence'

const seen = async () => {
  useQueryForTests((async () => [{ id: 'ipad', monitor_id: 'n', last_seen_at: null }]) as unknown as Query)
  return (await nurseryPresence('h', [{ id: 'n', room_name: 'r' }])).get('n')!
}
afterEach(() => { vi.unstubAllEnvs(); useQueryForTests(null); Object.assign(room, { attributes: null, away: undefined }) })

it('passes on what an iPad says of alerts, in LiveKit and out of it', async () => {
  room.attributes = { capture: 'ready', notices: 'yd' }
  expect(await seen()).toMatchObject({ online: true, capture: 'ready', notices: { hears: true, sees: 'dark' } })
  Object.assign(room, { attributes: null, away: { connectedDevice: 'ipad', asleep: true, capture: 'failed|off' } })
  expect(await seen()).toMatchObject({ online: true, asleep: true, capture: 'failed', notices: 'off' })
  room.away = { connectedDevice: 'ipad', asleep: true, capture: 'ready|y-' }
  expect(await seen()).toMatchObject({ capture: 'ready', notices: { hears: true, sees: null } })
})

it('says nothing of alerts where the iPad doesn’t', async () => {
  for (const attributes of [{ capture: 'ready' }, { capture: 'ready', notices: '' }] as Record<string, string>[]) {
    room.attributes = attributes
    expect(await seen()).not.toHaveProperty('notices')
  }
  room.attributes = null
  for (const [away, capture] of [[{}, 'ready'], [{ capture: 'camera' }, 'camera'], [{ capture: 'new word' }, 'failed']] as const) {
    room.away = { connectedDevice: 'ipad', asleep: true, ...away }
    const presence = await seen()
    expect(presence).toMatchObject({ capture, asleep: true })
    expect(presence).not.toHaveProperty('notices')
  }
})

it('reads the camera of an iPad that is never in LiveKit, also if it still speaks of alerts', async () => {
  vi.stubEnv('LIVEKIT_HOUSEHOLDS', 'somebody else')
  room.away = { connectedDevice: 'ipad', asleep: true, capture: 'ready|y-' }
  const presence = await seen()
  expect(presence).toMatchObject({ online: true, capture: 'ready' })
  for (const field of ['notices', 'asleep']) expect(presence).not.toHaveProperty(field)
})

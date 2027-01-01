// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'

// A phone that lost its access hears it first on its line to the room.

const line = vi.hoisted(() => ({ open: vi.fn(() => ({ close: () => undefined })) }))
vi.mock('../utils/direct/signal', () => ({ openPhoneSignal: line.open }))
vi.mock('../utils/direct/homeSource', () => ({ createHomeSource: () => ({}) }))

import { openHomeRoom } from '../utils/direct/homeRoom'

it('tells whoever shows the room that our server refused its line', () => {
  vi.stubGlobal('RTCPeerConnection', class { static generateCertificate = async () => ({}) })
  const refused = vi.fn()
  openHomeRoom({
    credential: { deviceId: 'phone', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Phone' }, nurseryId: 'm',
    pictureWanted: () => true, liveKitNow: false, liveKit: async () => { throw new Error('not now') }, refused
  }, {} as never)
  const given = line.open.mock.calls[0] as unknown[]
  expect(refused).not.toHaveBeenCalled()
  ;(given.at(-1) as () => void)()
  expect(refused).toHaveBeenCalledTimes(1)
  vi.unstubAllGlobals()
})

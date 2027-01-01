// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// What the iPad does with the list of phones that comes with its ticket.

type Events = { allowed(devices?: string[], talk?: boolean): void; refused(): void; welcome(): void }
const line = vi.hoisted(() => ({ events: null as unknown as Events, send: vi.fn(() => true), check: vi.fn(), close: vi.fn() }))
const nursery = vi.hoisted(() => ({ allow: vi.fn(), recheck: vi.fn(), close: vi.fn(), opened: vi.fn() }))
vi.mock('../utils/direct/signal', () => ({
  openNurserySignal: (_credential: unknown, _with: unknown, events: Events) => { line.events = events; return line }
}))
const opened = vi.hoisted(() => ({ media: null as unknown as (kind: string, gone: () => void) => Promise<unknown>, allowed: null as unknown as () => Promise<string[]> }))
const api = vi.hoisted(() => ({ getDirectAccess: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
vi.mock('../utils/direct/nursery', () => ({
  createDirectNursery: (options: typeof opened & { openMedia: typeof opened.media }) => { opened.media = options.openMedia; opened.allowed = options.allowed; return nursery }
}))
vi.mock('../utils/direct/grant', async original => ({
  ...await original<typeof import('../utils/direct/grant')>(),
  createIdentity: () => ({ get: async () => ({}), with: vi.fn(), outdated: vi.fn(), accepted: vi.fn() })
}))
import { useDirectStreams } from '../composables/useDirectStreams'

const broken = new Set<string>()
const mayTalk = vi.fn()
const start = () => {
  const streams = useDirectStreams({
    wanted: () => true, inLiveKit: () => true, mayAskAgain: async () => true, mayTalk,
    openMedia: async kind => {
      if (broken.has(kind)) throw new Error('in use')
      return { track: { kind } as MediaStreamTrack, giveBack: () => undefined }
    }
  })
  streams.start({ deviceId: 'ipad' } as never, 'maya')
  return streams
}
beforeEach(() => {
  vi.clearAllMocks()
  broken.clear()
  vi.stubGlobal('RTCPeerConnection', class { static generateCertificate = async () => ({}) })
})
afterEach(() => { vi.unstubAllGlobals() })

it('keeps only the phones named with the ticket, without asking again', () => {
  start()
  line.events.allowed(['one'])
  expect(nursery.allow).toHaveBeenLastCalledWith(['one'])
  line.events.allowed([])
  expect(nursery.allow).toHaveBeenLastCalledWith([])
  expect(nursery.recheck).not.toHaveBeenCalled()
})

it('passes on whether parents may still talk, each time our server says it', async () => {
  start()
  line.events.allowed(undefined)
  expect(mayTalk).not.toHaveBeenCalled()
  line.events.allowed(['one'], true)
  expect(mayTalk).toHaveBeenLastCalledWith(true)
  // Asked each hour while a phone is streamed to. Absent means off.
  api.getDirectAccess.mockResolvedValue({ devices: ['one'] })
  expect(await opened.allowed()).toEqual(['one'])
  expect(mayTalk).toHaveBeenLastCalledWith(false)
})

it('asks when the ticket named nobody either way, when it is refused, and when LiveKit hints at a change', () => {
  const streams = start()
  line.events.allowed(undefined)
  expect(nursery.recheck).toHaveBeenCalledTimes(1)
  line.events.refused()
  expect(nursery.recheck).toHaveBeenCalledTimes(2)
  streams.recheck()
  expect(nursery.recheck).toHaveBeenCalledTimes(3)
  expect(nursery.allow).not.toHaveBeenCalled()
})

it('tells phones not to wait for it only while the microphone fails, never for the camera', async () => {
  start()
  await vi.waitFor(() => expect(line.send).toHaveBeenLastCalledWith({ type: 'direct', ready: true }))
  broken.add('video')
  await expect(opened.media('video', () => undefined)).rejects.toThrow()
  await new Promise(resolve => setTimeout(resolve))
  expect(line.send).toHaveBeenCalledTimes(1)
  // A camera that works says nothing about the microphone.
  broken.delete('video')
  broken.add('audio')
  await expect(opened.media('audio', () => undefined)).rejects.toThrow()
  await vi.waitFor(() => expect(line.send).toHaveBeenLastCalledWith({ type: 'direct', ready: false }))
  await opened.media('video', () => undefined)
  await new Promise(resolve => setTimeout(resolve))
  expect(line.send).toHaveBeenLastCalledWith({ type: 'direct', ready: false })
  broken.clear()
  await opened.media('audio', () => undefined)
  await vi.waitFor(() => expect(line.send).toHaveBeenLastCalledWith({ type: 'direct', ready: true }))
})

it('tells the phones that wait which device opened', () => {
  const streams = start()
  streams.opened('video')
  expect(nursery.opened.mock.calls).toEqual([['video']])
  streams.stop()
  streams.opened('video')
  expect(nursery.opened).toHaveBeenCalledTimes(1)
})

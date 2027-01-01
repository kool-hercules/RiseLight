import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => {
  class FakeRoom {
    static all: FakeRoom[] = []
    order: string[] = []
    gone: (() => void) | null = null
    publishing: Promise<unknown> = Promise.resolve()
    renamed: ((publication: object) => void) | null = null
    on = (event: string, run: () => void) => { if (event === 'gone') this.gone = run; else this.renamed = run }
    connect = async (_url: string, _token: string, options: unknown) => { this.order.push(`connect ${JSON.stringify(options)}`) }
    disconnect = async () => { this.order.push('disconnect'); this.gone?.() }
    localParticipant = {
      setTrackSubscriptionPermissions: (all: boolean, who: unknown) => { this.order.push(`only ${all} ${JSON.stringify(who)}`) },
      publishTrack: async (track: unknown) => { this.order.push('publish'); await this.publishing; return { trackSid: `TR_${track}` } },
      unpublishTrack: async () => { this.order.push('unpublish') }
    }
    constructor() { FakeRoom.all.push(this) }
  }
  return { FakeRoom, getMediaToken: vi.fn() }
})
vi.mock('livekit-client', () => ({ Room: fake.FakeRoom, RoomEvent: { Disconnected: 'gone', LocalTrackPublished: 'published' }, Track: { Source: { Microphone: 'microphone' } } }))
vi.mock('../utils/monitorApi', () => ({ getMediaToken: fake.getMediaToken }))
import { createTalkRoom } from '../utils/talk/talkRoom'

const phone = { deviceId: 'phone' } as never
const track = 'mic' as never

describe('the connection a phone talks on in LiveKit', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    fake.FakeRoom.all = []
    fake.getMediaToken.mockReset().mockResolvedValue({ wsUrl: 'ws', token: 't', nursery: { id: 'maya' } })
  })
  afterEach(() => { vi.useRealTimers() })

  it('lets that iPad alone hear it before anything is sent, and takes it back when the parent lets go', async () => {
    const room = createTalkRoom()
    const named = vi.fn()
    await (await room.enter(phone, 'maya', 'ipad')).send(track, named)
    expect(named.mock.calls).toEqual([['TR_mic']])
    expect(fake.getMediaToken).toHaveBeenCalledWith(phone, 'talk', 'maya')
    room.rest()
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.FakeRoom.all[0]!.order).toEqual(['connect {"autoSubscribe":false}', 'only false [{"participantIdentity":"ipad","allowAll":true}]', 'publish', 'unpublish'])
  })

  it('takes back what was still being published when the parent let go', async () => {
    const room = createTalkRoom()
    const joined = await room.enter(phone, 'maya', 'ipad')
    let done!: () => void
    fake.FakeRoom.all[0]!.publishing = new Promise<void>(resolve => { done = resolve })
    const named = vi.fn()
    const sending = joined.send(track, named)
    room.rest()
    await vi.advanceTimersByTimeAsync(0)
    done()
    await sending
    expect(fake.FakeRoom.all[0]!.order.at(-1)).toBe('unpublish')
    expect(named).not.toHaveBeenCalled()
  })

  it('says the new name when LiveKit sends it again after a reconnect, and takes it back if the parent has let go', async () => {
    const room = createTalkRoom()
    const named = vi.fn()
    await (await room.enter(phone, 'maya', 'ipad')).send(track, named)
    const live = fake.FakeRoom.all[0]!
    live.renamed!({ trackSid: 'TR_2', track: { mediaStreamTrack: track } })
    expect(named).toHaveBeenLastCalledWith('TR_2')
    expect(live.order).not.toContain('unpublish')
    room.rest()
    await vi.advanceTimersByTimeAsync(0)
    live.order.length = 0
    live.renamed!({ trackSid: 'TR_3', track: { mediaStreamTrack: track } })
    expect(named).toHaveBeenCalledTimes(2)
    expect(live.order).toEqual(['unpublish'])
  })

  it('is used again within half a minute, and left after it', async () => {
    const room = createTalkRoom()
    await room.enter(phone, 'maya', 'ipad')
    room.rest()
    await vi.advanceTimersByTimeAsync(20_000)
    await room.enter(phone, 'maya', 'ipad')
    await vi.advanceTimersByTimeAsync(40_000)
    expect(fake.FakeRoom.all).toHaveLength(1)
    expect(fake.FakeRoom.all[0]!.order).not.toContain('disconnect')
    room.rest()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fake.FakeRoom.all[0]!.order.at(-1)).toBe('disconnect')
  })

  it('never uses one room’s connection for another, nor a token for another room', async () => {
    const room = createTalkRoom()
    await room.enter(phone, 'maya', 'ipad')
    await expect(room.enter(phone, 'leo', 'other')).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.FakeRoom.all).toHaveLength(1)
    expect(fake.FakeRoom.all[0]!.order.at(-1)).toBe('disconnect')
  })

  it('joins anew after it was lost or could not be joined', async () => {
    const room = createTalkRoom()
    await room.enter(phone, 'maya', 'ipad')
    fake.FakeRoom.all[0]!.gone!()
    await room.enter(phone, 'maya', 'ipad')
    expect(fake.FakeRoom.all).toHaveLength(2)
    room.leave()
    fake.getMediaToken.mockRejectedValueOnce(new Error('off'))
    await expect(room.enter(phone, 'maya', 'ipad')).rejects.toThrow('off')
    // Two imports at the same time can get the real LiveKit from Vitest instead of the stand-in.
    await vi.dynamicImportSettled()
    await room.enter(phone, 'maya', 'ipad')
    expect(fake.FakeRoom.all).toHaveLength(3)
  })
})

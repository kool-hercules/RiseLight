// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeAs, FakePeer, print } from './helpers/fakePeer'
import { createDirectTalk } from '../utils/talk/directTalk'
import type { TalkAnswer } from '../utils/talk/talkMessages'
import type { Turn } from '../utils/talk/talkSpeaker'

describe('a parent’s voice on the home Wi-Fi, on the iPad', () => {
  let turn: Turn | null
  let refuses: boolean
  const speaker = {
    begin: vi.fn(async (next: Turn) => { if (turn || refuses) return false; turn = next; return true }),
    play: vi.fn(), end: vi.fn((id: string) => { if (turn?.id !== id) return; const ending = turn; turn = null; ending.over() }),
    isBusy: () => turn !== null, state: () => turn ? 'busy' as const : 'ready' as const, allow: vi.fn(), close: vi.fn()
  }
  let talk: ReturnType<typeof createDirectTalk>
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('RTCPeerConnection', FakePeer)
    FakePeer.all = []
    turn = null
    refuses = false
    talk = createDirectTalk(speaker)
  })
  afterEach(() => vi.unstubAllGlobals())

  const phone = (session: string) => {
    const said: TalkAnswer[] = []
    return { session, said, say: (message: TalkAnswer) => { said.push(message) } }
  }
  const sdp = describeAs(print('BB'), ['audio'])
  const talks = async (from: ReturnType<typeof phone>, id = 't') => {
    talk.hear(from, { type: 'talk-offer', id, sdp })
    await vi.waitFor(() => expect(from.said).toContainEqual(expect.objectContaining({ type: 'talk-answer', id })))
    return FakePeer.all.at(-1)!
  }
  const over = (peer: FakePeer) => {
    expect(turn).toBeNull()
    expect(peer.connectionState).toBe('closed')
  }
  const route = (peer: FakePeer, remote: string, type = 'host') => {
    peer.stats.set('p', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'l', remoteCandidateId: 'r' })
    peer.stats.set('l', { address: '192.168.1.2', candidateType: 'host' }).set('r', { address: remote, candidateType: type })
    peer.connect()
  }

  it('takes the voice and sends nothing back', async () => {
    const peer = await talks(phone('mom'))
    expect(peer.transceivers.map(({ direction }) => direction)).toEqual(['recvonly'])
    const track = { kind: 'audio' }
    ;(peer as unknown as { ontrack: (event: object) => void }).ontrack({ track, receiver: {} })
    expect(speaker.play).toHaveBeenCalledWith('t', track, expect.any(Function))
  })

  it.each([
    ['a picture too', describeAs(print('BB'))], ['a picture', describeAs(print('BB'), ['video'])], ['nothing', 'v=0\r\n']
  ])('takes no offer of %s', async (_what, offered) => {
    talk.hear(phone('mom'), { type: 'talk-offer', id: 't', sdp: offered })
    await Promise.resolve()
    expect(speaker.begin).not.toHaveBeenCalled()
  })

  it('goes on over an address at home', async () => {
    const mom = phone('mom')
    route(await talks(mom), '192.168.1.20')
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(turn?.id).toBe('t')
    expect(mom.said).not.toContainEqual(expect.objectContaining({ type: 'talk-refused' }))
  })

  it.each([['from outside the home', '203.0.113.7', 'host'], ['through a relay', '192.168.1.20', 'relay']])('ends one that comes %s', async (_how, address, type) => {
    const mom = phone('mom')
    const peer = await talks(mom)
    route(peer, address, type)
    await vi.waitFor(() => over(peer))
    expect(mom.said).toContainEqual({ type: 'talk-refused', id: 't', why: 'failed' })
  })

  it('takes none that offers only addresses outside the home', async () => {
    talk.hear(phone('mom'), { type: 'talk-offer', id: 't', sdp: sdp.replace('192.168.1.20', '203.0.113.7') })
    await vi.waitFor(() => expect(FakePeer.all[0]?.remote).toBeTruthy())
    expect(FakePeer.all[0].remote).not.toContain('a=candidate:')
  })

  it('is ended by the phone that talks, and by no other, even one that knows its name', async () => {
    const peer = await talks(phone('mom'))
    talk.hear(phone('dad'), { type: 'talk-end', id: 't' })
    talk.hear(phone('mom'), { type: 'talk-end', id: 'other' })
    talk.gone('dad')
    expect(turn?.id).toBe('t')
    talk.hear(phone('mom'), { type: 'talk-end', id: 't' })
    over(peer)
  })

  it('ends when that phone is gone', async () => {
    const peer = await talks(phone('mom'))
    talk.gone('mom')
    over(peer)
  })

  it('ends when its connection fails', async () => {
    const peer = await talks(phone('mom'))
    peer.connectionState = 'failed'
    peer.onconnectionstatechange?.()
    over(peer)
  })

  it('starts over for the phone that talks, and not for another', async () => {
    const first = await talks(phone('mom'))
    talk.hear(phone('dad'), { type: 'talk-offer', id: 'd', sdp })
    await Promise.resolve()
    expect(turn?.id).toBe('t')
    await talks(phone('mom'), 'u')
    expect(first.connectionState).toBe('closed')
    expect(turn?.id).toBe('u')
  })

  it('opens no connection for one that is refused', async () => {
    refuses = true
    talk.hear(phone('mom'), { type: 'talk-offer', id: 't', sdp })
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(FakePeer.all).toEqual([])
  })
})

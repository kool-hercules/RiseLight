import { hasAddress, onlyHomeAddresses, routeOf, staysHome } from '../direct/localNetwork'
import { gathered } from '../direct/nursery'
import { newUuid } from '../uuid'
import type { TalkLine } from './talkLine'
import type { TalkRefusal } from './talkMessages'

// One press of the button on the phone, on either path. It takes a microphone
// that is opened and closed elsewhere (useTalk.ts), and only passes on what the
// iPad says: being connected proves nothing.

export interface TalkCallOptions {
  line: TalkLine
  microphone: Promise<MediaStreamTrack>
  /** LiveKit only: publishes it, and says what the iPad will call it, again whenever a reconnect gives it another name. */
  publish: (track: MediaStreamTrack, named: (id: string) => void) => Promise<unknown>
  /** The iPad's word, about once a second. */
  heard: (heard: boolean) => void
  /** It can't go on. At most once, and not after end(). */
  failed: (why: TalkRefusal) => void
}

export const startTalkCall = ({ line, microphone, publish, heard, failed }: TalkCallOptions): { end: () => void } => {
  let id: string | null = line.path === 'direct' ? newUuid() : null
  let peer: RTCPeerConnection | null = null
  let over = false
  /** In LiveKit the iPad may answer before this phone has learnt what its microphone is called there. */
  let early: Parameters<Parameters<TalkLine['listen']>[0]>[0][] = []

  const end = (): void => {
    if (over) return
    over = true
    stopListening()
    if (line.path === 'direct' && id) line.say?.({ type: 'talk-end', id })
    peer?.close()
  }
  const fail = (why: TalkRefusal): void => {
    if (over) return
    end()
    failed(why)
  }

  const take = (message: Parameters<Parameters<TalkLine['listen']>[0]>[0]): void => {
    if (over || !('id' in message)) return
    if (message.id !== id) {
      if (line.path === 'livekit') early = [...early.slice(-9), message]
      return
    }
    if (message.type === 'talk-heard') heard(message.heard)
    if (message.type === 'talk-refused') fail(message.why)
    if (message.type === 'talk-answer') void peer?.setRemoteDescription({ type: 'answer', sdp: onlyHomeAddresses(message.sdp) }).catch(() => fail('failed'))
  }
  const stopListening = line.listen(take)

  const direct = async (own: string): Promise<void> => {
    const opened = peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
    opened.onconnectionstatechange = () => {
      if (opened.connectionState === 'failed') return fail('failed')
      if (opened.connectionState !== 'connected') return
      void routeOf(opened).then(({ local, remote, relayed }) => { if (relayed || !staysHome(local, remote)) fail('failed') }).catch(() => undefined)
    }
    // Set up while the microphone still opens. The iPad isn't asked before that: other phones hear nothing of the room from then on.
    const { sender } = opened.addTransceiver('audio', { direction: 'sendonly' })
    await opened.setLocalDescription()
    const sdp = onlyHomeAddresses(await gathered(opened))
    const track = await microphone
    if (over) return
    await sender.replaceTrack(track)
    if (over) return
    if (!hasAddress(sdp) || !line.say?.({ type: 'talk-offer', id: own, sdp })) fail('failed')
  }
  const throughLiveKit = async (): Promise<void> => {
    const track = await microphone
    if (over) return
    await publish(track, name => {
      if (over || id === name) return
      id = name
      for (const message of early.splice(0)) take(message)
    })
  }
  void (id !== null ? direct(id) : throughLiveKit()).catch(() => fail('failed'))

  return { end }
}

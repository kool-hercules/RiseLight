import { hasAddress, onlyHomeAddresses, routeOf, staysHome } from '../direct/localNetwork'
import { kindsIn } from '../direct/messages'
import { gathered } from '../direct/nursery'
import { arrivedOn } from '../direct/soundPath'
import type { TalkSpeaker } from './talkSpeaker'
import type { TalkAnswer, TalkRequest } from './talkMessages'

// The iPad's side of a parent's voice on the home Wi-Fi. It has a connection of
// its own, set up over the link of the stream that phone watches: only a phone our
// server vouched for has one, and trouble here never touches that stream.

/** The stream it is asked for on. */
export interface TalkingPhone { session: string; say: (message: TalkAnswer) => void }

export const createDirectTalk = (speaker: TalkSpeaker) => {
  let current: { session: string; id: string } | null = null

  const offer = async (phone: TalkingPhone, { id, sdp }: Extract<TalkRequest, { type: 'talk-offer' }>): Promise<void> => {
    if (typeof id !== 'string' || !id || typeof sdp !== 'string' || kindsIn(sdp).join() !== 'audio') return
    // The same phone asks anew: its last one is over, whatever this end thinks.
    if (current?.session === phone.session) {
      if (current.id === id) return
      speaker.end(current.id)
    }
    let peer: RTCPeerConnection | null = null
    let over = false
    // Known from the first moment on, so that it can be ended while it starts.
    if (!speaker.isBusy()) current = { session: phone.session, id }
    const began = await speaker.begin({
      id,
      say: phone.say,
      over: () => {
        over = true
        if (current?.id === id) current = null
        peer?.close()
      }
    })
    if (!began && current?.id === id) current = null
    if (!began || over) return
    const failed = (): void => {
      if (over) return
      phone.say({ type: 'talk-refused', id, why: 'failed' })
      speaker.end(id)
    }
    try {
      const opened = peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
      opened.ontrack = ({ track, receiver }) => { if (track.kind === 'audio') speaker.play(id, track, () => arrivedOn(receiver)) }
      opened.onconnectionstatechange = () => {
        if (opened.connectionState === 'failed') return failed()
        if (opened.connectionState !== 'connected') return
        void routeOf(opened).then(({ local, remote, relayed }) => { if (relayed || !staysHome(local, remote)) failed() }).catch(() => undefined)
      }
      await opened.setRemoteDescription({ type: 'offer', sdp: onlyHomeAddresses(sdp) })
      // Its voice comes in, and nothing goes out on this one.
      opened.getTransceivers().forEach((transceiver, place) => { transceiver.direction = place ? 'inactive' : 'recvonly' })
      await opened.setLocalDescription()
      const answer = onlyHomeAddresses(await gathered(opened))
      if (over) return
      if (!hasAddress(answer)) return failed()
      phone.say({ type: 'talk-answer', id, sdp: answer })
    } catch {
      failed()
    }
  }

  return {
    hear: (phone: TalkingPhone, message: TalkRequest): void => {
      if (message.type === 'talk-offer') void offer(phone, message)
      else if (current?.session === phone.session && current.id === message.id) speaker.end(message.id)
    },
    /** That phone no longer watches, or hasn't been heard from: then it doesn't talk either. */
    gone: (session: string): void => { if (current?.session === session) speaker.end(current.id) }
  }
}
export type DirectTalk = ReturnType<typeof createDirectTalk>

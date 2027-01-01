import { newUuid } from '../uuid'
import { captureReport, type CaptureReport } from '../nurseryStatus'
import { checkGrant, type Identity } from './grant'
import { hasAddress, onlyHomeAddresses, routeOf, staysHome } from './localNetwork'
import { isApart, LINK_CHANNEL, parseMessage, withoutApart, type LinkMessage, type NurseryMessage, type PhoneMessage, type Presence, type Refusal, type Signal } from './messages'
import type { PhoneSays } from '../roomControl/messages'
import { gathered } from './nursery'
import { arrivedOn, type Arrived } from './soundPath'
import { createTalkEars, type TalkLine } from '../talk/talkLine'
import { isBusy, type RoomTalkState } from '../talk/talkMessages'

// The phone's side of one direct connection to one nursery. Used once: a new
// attempt is a new link.

/** From asking until connected; then it is given up. */
export const LINK_LIMIT_MS = 8_000
/** The service takes 60 messages a minute from a phone. */
const REPEAT_OFFER_MS = 1_000
const HERE_MS = 1_000
/** The iPad says how loud its microphone is every second. */
const LEVEL_HOLDS_MS = 5_000
/** Sent again this often; our server is asked only once the grant is hours old (grant.ts). */
const RENEW_GRANT_MS = 60 * 60_000

/**
 * `apart`: this iPad can't send one phone its picture and its sound apart.
 * `unanswered`: nothing came back from the iPad, so this says nothing about the Wi-Fi.
 */
export type LinkEnd = Refusal | 'unreachable' | 'unanswered' | 'ended' | 'untrusted' | 'apart'

export interface DirectLinkOptions {
  nurseryId: string
  signal: Signal<PhoneMessage, NurseryMessage | Presence>
  identity: () => Promise<Identity>
  pictureWanted: () => boolean
  /** Shown so large that a sharper one would look better. */
  detailWanted?: () => boolean
  /** Something else plays the sound, on a connection of its own (native audio on iOS). */
  pictureOnly?: boolean
  track: (track: MediaStreamTrack) => void
  /** Why the iPad sends no picture or sound. */
  nurserySays?: (report: CaptureReport) => void
  /** What it says about the room's light. */
  controlSays?: (message: unknown) => void
  /** At most once, and not after close(). */
  ended: (why: LinkEnd, cause?: unknown) => void
}

export interface DirectLink {
  /** Of the sound; with `pictureOnly`, of the picture or of the iPad's word that it sends none. */
  arrived(): Promise<Arrived | null>
  soundBytes(): Promise<number | null>
  pictureBytes(): Promise<number | null>
  /** What the iPad last said of its microphone; null if it hasn't lately. */
  microphoneLevel(): number | null
  /** WebRTC's total of the loudness it has played; null where the browser has none. */
  soundEnergy(): Promise<number | null>
  pictureChanged(): void
  /** To talk to the room; null while the link isn't open. */
  talk(): TalkLine | null
  /** Asks the iPad something about the room's light. False if it can't be sent now. */
  tell(message: PhoneSays): boolean
  close(): void
}

export const createDirectLink = (options: DirectLinkOptions): DirectLink => {
  const { nurseryId, signal } = options
  const session = newUuid()
  let peer: RTCPeerConnection | null = null
  let link: RTCDataChannel | null = null
  let sound: RTCRtpReceiver | null = null
  let picture: RTCRtpReceiver | null = null
  let saysNone = 0
  let over = false
  let answered = false
  let said: { level: number; at: number } | null = null
  const timers: { limit?: ReturnType<typeof setTimeout>; offer?: ReturnType<typeof setInterval>; here?: ReturnType<typeof setInterval>; grant?: ReturnType<typeof setInterval> } = {}
  // Browsers decode sound that nothing plays only if an element takes it, and
  // decoded sound is the proof that this path works. Always muted.
  const probe = new Audio()
  probe.muted = true

  const say = (message: LinkMessage): boolean => {
    try {
      if (link?.readyState !== 'open') return false
      link.send(JSON.stringify(message))
      return true
    } catch {
      // Closing; whoever watches the sound will notice.
      return false
    }
  }
  const ears = createTalkEars()
  let talkSaid: { state: RoomTalkState; at: number } | null = null
  const talkLine: TalkLine = {
    path: 'direct',
    // One that falls silent while somebody talks may go on sending something else
    // than its microphone, and no longer vouches for that.
    iPad: () => !talkSaid ? null : performance.now() - talkSaid.at < LEVEL_HOLDS_MS ? talkSaid.state : isBusy(talkSaid.state) ? 'busy' : null,
    listen: ears.listen,
    say: message => !over && say(message)
  }
  const sayHere = (): void => { say({ type: 'here', picture: options.pictureWanted(), ...(options.detailWanted?.() && { detail: true }) }) }

  const close = (tell = true): void => {
    if (over) return
    over = true
    clearTimeout(timers.limit)
    for (const timer of [timers.offer, timers.here, timers.grant]) clearInterval(timer)
    stopListening()
    if (tell) {
      say({ type: 'bye' })
      signal.send({ type: 'bye', session })
    }
    probe.srcObject = null
    peer?.close()
  }
  const end = (why: LinkEnd, cause?: unknown): void => {
    if (over) return
    close(why !== 'ended')
    options.ended(why, cause)
  }

  const accept = async (message: Extract<NurseryMessage, { type: 'answer' }>): Promise<void> => {
    if (answered || !peer) return
    answered = true
    clearInterval(timers.offer)
    const { publicKey, now } = await options.identity()
    // Whoever carried this could have answered in the iPad's place.
    const grant = await checkGrant(message.grant, { publicKey, kind: 'nursery', nursery: nurseryId, sdp: message.sdp, now: now() })
    if (over) return
    if (!grant) return end('untrusted')
    if (options.pictureOnly && !isApart(message.sdp)) return end('apart')
    await peer.setRemoteDescription({ type: 'answer', sdp: onlyHomeAddresses(withoutApart(message.sdp)) })
  }

  const stopListening = signal.listen(message => {
    if (!('session' in message) || message.session !== session) return
    if (message.type === 'answer') void accept(message).catch(cause => end('unreachable', cause))
    if (message.type === 'refused') end(message.reason)
    if (message.type === 'bye') end('ended')
  })

  const start = async (): Promise<void> => {
    const own = await options.identity()
    if (over) return
    const opened = peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', certificates: [own.certificate] })
    link = opened.createDataChannel(LINK_CHANNEL)
    link.onopen = () => {
      sayHere()
      timers.here = setInterval(sayHere, HERE_MS)
      timers.grant = setInterval(() => {
        void options.identity().then(({ grant }) => say({ type: 'grant', grant })).catch(() => undefined)
      }, RENEW_GRANT_MS)
    }
    link.onmessage = ({ data }) => {
      const message = parseMessage<LinkMessage>(data)
      if (message?.type === 'bye') end('ended')
      const report = message?.type === 'capture' ? captureReport(message.capture) : null
      if (report && !over) options.nurserySays?.(report)
      if (message?.type === 'talk-ready') talkSaid = { state: message.busy === true ? message.alive === true ? 'busy-alive' : 'busy' : message.pause === true ? 'pause' : 'ready', at: performance.now() }
      if (message?.type === 'talk-off') talkSaid = null
      if (message?.type === 'talk-answer' || message?.type === 'talk-refused' || message?.type === 'talk-heard') ears.tell(message)
      if (message?.type === 'control' && !over) options.controlSays?.(message)
      if (message?.type === 'picture' && message.sent === false) saysNone++
      if (message?.type === 'microphone' && Number.isFinite(message.level)) said = { level: message.level, at: performance.now() }
    }
    if (!options.pictureOnly) sound = opened.addTransceiver('audio', { direction: 'recvonly' }).receiver
    picture = opened.addTransceiver('video', { direction: 'recvonly' }).receiver
    opened.ontrack = ({ track }) => {
      if (over) return
      if (track.kind === 'audio') {
        probe.srcObject = new MediaStream([track])
        void probe.play().catch(() => undefined)
      }
      options.track(track)
    }
    opened.onconnectionstatechange = () => {
      if (opened.connectionState === 'failed') return end('unreachable')
      if (opened.connectionState !== 'connected') return
      clearTimeout(timers.limit)
      void routeOf(opened).then(({ local, remote, relayed }) => {
        if (relayed || !staysHome(local, remote)) end('unreachable')
      }).catch(() => undefined)
    }
    await opened.setLocalDescription()
    const sdp = onlyHomeAddresses(await gathered(opened))
    if (over) return
    if (!hasAddress(sdp)) return end('unreachable')
    // Each with the grant that holds now: access may change while we ask.
    const offer = (grant: string): void => { signal.send({ type: 'offer', session, sdp, grant }) }
    offer(own.grant)
    timers.offer = setInterval(() => {
      void options.identity().then(({ grant }) => { if (!over && !answered) offer(grant) }).catch(() => undefined)
    }, REPEAT_OFFER_MS)
  }
  timers.limit = setTimeout(() => end(answered ? 'unreachable' : 'unanswered'), LINK_LIMIT_MS)
  void start().catch(cause => end('unreachable', cause))

  const bytesOf = async (receiver: RTCRtpReceiver | null): Promise<number | null> => {
    if (!receiver || over) return null
    for (const stat of (await receiver.getStats()).values()) if (stat.type === 'inbound-rtp') return stat.bytesReceived ?? 0
    return null
  }

  const energy = async (): Promise<number | null> => {
    if (!sound || over) return null
    for (const stat of (await sound.getStats()).values()) if (stat.type === 'inbound-rtp') return stat.totalAudioEnergy ?? null
    return null
  }

  return {
    soundEnergy: energy,
    arrived: async () => {
      if (!options.pictureOnly) return arrivedOn(sound)
      const seen = await arrivedOn(picture)
      return seen && { packets: seen.packets + saysNone, samples: null }
    },
    soundBytes: () => bytesOf(sound),
    pictureBytes: () => bytesOf(picture),
    microphoneLevel: () => said && performance.now() - said.at < LEVEL_HOLDS_MS ? said.level : null,
    pictureChanged: sayHere,
    talk: () => over || link?.readyState !== 'open' ? null : talkLine,
    tell: message => !over && say(message),
    close: () => close()
  }
}

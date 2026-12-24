import { checkGrant, type Identity } from './grant'
import { hasAddress, onlyHomeAddresses, routeOf, staysHome } from './localNetwork'
import { LINK_CHANNEL, parseMessage, type LinkMessage, type NurseryMessage, type PhoneMessage, type Refusal, type Signal } from './messages'

// The nursery's side of direct streaming: answers phones our server vouches
// for, sends each a copy of the camera and microphone, and stops the moment a
// phone is gone, loses its access, or monitoring is switched off.

/** Each phone costs the iPad an encoder of its own. More phones use LiveKit. */
export const MAX_PHONES = 2
/** From the answer until the phone is connected. */
export const CONNECT_LIMIT_MS = 10_000
/** A phone says it is there every second. */
export const GONE_AFTER_MS = 10_000
/** How often our server is asked who may still watch, besides whenever something hints at a change. */
export const RECHECK_MS = 60_000
/** Close to what LiveKit is sent at 720p. */
const VIDEO = { maxBitrate: 1_700_000, maxFramerate: 15 }
const AUDIO = { maxBitrate: 48_000 }

export interface DirectMedia {
  audio: MediaStreamTrack
  video: MediaStreamTrack
  giveBack(): void
}

export interface DirectNurseryOptions {
  nurseryId: string
  signal: Signal<NurseryMessage, PhoneMessage>
  identity: () => Promise<Identity>
  /** Monitoring is on. Looked at again after every wait. */
  wanted: () => boolean
  /** Copies of the camera and microphone; `gone` if a device stops. Throws if one won't open. */
  openMedia: (gone: () => void) => Promise<DirectMedia>
  /** Which of these devices may still watch, by our server's word. */
  stillAllowed: (devices: string[]) => Promise<string[]>
  /** The phones being streamed to. */
  onPhones: (devices: string[]) => void
}

interface Session {
  id: string
  device: string
  peer: RTCPeerConnection
  media: DirectMedia | null
  link: RTCDataChannel | null
  answer: NurseryMessage | null
  picture: boolean
  connected: boolean
  heardAt: number
  timers: { connect?: ReturnType<typeof setTimeout>; grant?: ReturnType<typeof setTimeout> }
}

export const createDirectNursery = (options: DirectNurseryOptions) => {
  const { nurseryId, signal } = options
  const sessions = new Map<string, Session>()
  let closed = false

  const report = (): void => options.onPhones([...new Set([...sessions.values()].filter(({ media }) => media).map(({ device }) => device))])

  const drop = (session: Session, tell = true): void => {
    if (sessions.get(session.id) !== session) return
    sessions.delete(session.id)
    clearTimeout(session.timers.connect)
    clearTimeout(session.timers.grant)
    if (tell) {
      try {
        if (session.link?.readyState === 'open') session.link.send(JSON.stringify({ type: 'bye' } satisfies LinkMessage))
      } catch {
        // Already closing. The phone hears it from the service, or misses the sound.
      }
      signal.send({ type: 'bye', session: session.id }, session.device)
    }
    // Off first: closing the connection must never keep the camera on.
    session.media?.giveBack()
    session.media = null
    session.peer.close()
    report()
  }

  const endWith = (session: Session, exp: number, now: number): void => {
    clearTimeout(session.timers.grant)
    session.timers.grant = setTimeout(() => drop(session), Math.max(0, exp - now))
  }

  const senders = (session: Session, kind: 'audio' | 'video'): RTCRtpSender[] => session.peer.getTransceivers()
    .filter(({ receiver, direction }) => receiver.track.kind === kind && direction !== 'inactive')
    .map(({ sender }) => sender)

  const sendTracks = async (session: Session): Promise<void> => {
    await Promise.all([
      ...senders(session, 'audio').map(sender => sender.replaceTrack(session.media?.audio ?? null)),
      ...senders(session, 'video').map(sender => sender.replaceTrack(session.picture ? session.media?.video ?? null : null))
    ])
  }

  const openMedia = async (session: Session): Promise<boolean> => {
    let media: DirectMedia | null = null
    media = await options.openMedia(() => {
      // Another camera was chosen, or the system took one away: open it afresh.
      if (!media || session.media !== media) return
      session.media = null
      media.giveBack()
      void openMedia(session).then(open => open ? sendTracks(session) : undefined).catch(() => drop(session))
    })
    if (sessions.get(session.id) !== session || !options.wanted()) {
      media.giveBack()
      drop(session)
      return false
    }
    session.media = media
    return true
  }

  const hear = async (session: Session, data: unknown): Promise<void> => {
    const message = parseMessage<LinkMessage>(data)
    session.heardAt = performance.now()
    if (message?.type === 'here' && session.picture !== (message.picture === true)) {
      // Nobody sees it: don't keep encoding it.
      session.picture = message.picture === true
      await sendTracks(session)
    } else if (message?.type === 'grant') {
      const { publicKey, now } = await options.identity()
      const fingerprint = await grantedTo.get(session)
      const grant = await checkGrant(message.grant, { publicKey, kind: 'member', nursery: nurseryId, device: session.device, fingerprint, now: now() })
      if (grant && sessions.get(session.id) === session) endWith(session, grant.exp, now())
    } else if (message?.type === 'bye') {
      drop(session, false)
    }
  }
  /** The certificate each session was allowed for. */
  const grantedTo = new WeakMap<Session, string>()

  const refuse = (session: string, device: string, reason: Refusal): void => {
    signal.send({ type: 'refused', session, reason }, device)
  }

  const answer = async (device: string, offer: Extract<PhoneMessage, { type: 'offer' }>): Promise<void> => {
    const own = await options.identity()
    const grant = await checkGrant(offer.grant, { publicKey: own.publicKey, kind: 'member', nursery: nurseryId, device, sdp: offer.sdp, now: own.now() })
    if (!grant) return refuse(offer.session, device, 'grant')
    if (closed || !options.wanted()) return refuse(offer.session, device, 'off')
    if (sessions.has(offer.session)) return
    // A phone that asks again has lost its last connection, whatever this end thinks.
    for (const other of [...sessions.values()]) if (other.device === device) drop(other, false)
    if (sessions.size >= MAX_PHONES) return refuse(offer.session, device, 'full')

    const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', certificates: [own.certificate] })
    const session: Session = {
      id: offer.session, device, peer, media: null, link: null, answer: null, picture: true, connected: false, heardAt: performance.now(), timers: {}
    }
    sessions.set(session.id, session)
    grantedTo.set(session, grant.fingerprint)
    endWith(session, grant.exp, own.now())
    const here = (): boolean => sessions.get(session.id) === session
    try {
      // Before the answer: with the camera on, a browser gives its real address
      // instead of a stand-in name that some routers don't pass on.
      try {
        if (!await openMedia(session)) return
      } catch {
        refuse(session.id, device, 'camera')
        return drop(session, false)
      }
      report()
      peer.ondatachannel = ({ channel }) => {
        if (channel.label !== LINK_CHANNEL || session.link) return
        session.link = channel
        channel.onmessage = ({ data }) => { void hear(session, data).catch(() => undefined) }
      }
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'failed' || peer.connectionState === 'closed') return drop(session, false)
        if (peer.connectionState !== 'connected' || session.connected) return
        session.connected = true
        clearTimeout(session.timers.connect)
        void routeOf(peer).then(({ local, remote, relayed }) => {
          if (relayed || !staysHome(local, remote)) drop(session)
        }).catch(() => undefined)
      }
      await peer.setRemoteDescription({ type: 'offer', sdp: onlyHomeAddresses(offer.sdp) })
      if (!here()) return
      const free = { audio: true, video: true }
      for (const transceiver of peer.getTransceivers()) {
        const kind = transceiver.receiver.track.kind as 'audio' | 'video'
        // One of each, and never anything from the phone.
        transceiver.direction = free[kind] ? 'sendonly' : 'inactive'
        free[kind] = false
      }
      await sendTracks(session)
      await peer.setLocalDescription()
      for (const [kind, limits] of [['audio', AUDIO], ['video', VIDEO]] as const) {
        for (const sender of senders(session, kind)) {
          const parameters = sender.getParameters()
          if (parameters.encodings?.[0]) Object.assign(parameters.encodings[0], limits)
          await sender.setParameters(parameters).catch(() => undefined)
        }
      }
      const sdp = onlyHomeAddresses(await gathered(peer))
      if (!here()) return
      if (!hasAddress(sdp)) return drop(session)
      session.answer = { type: 'answer', session: session.id, sdp, grant: own.grant }
      signal.send(session.answer, device)
      session.timers.connect = setTimeout(() => { if (!session.connected) drop(session) }, CONNECT_LIMIT_MS)
    } catch {
      drop(session)
    }
  }

  // One at a time per phone: a repeated offer must not open a second camera.
  const answering = new Set<string>()
  const stopListening = signal.listen((message, from) => {
    if (closed) return
    if (message.type === 'bye') {
      const session = sessions.get(message.session)
      if (session?.device === from) drop(session, false)
    }
    if (message.type !== 'offer' || typeof message.session !== 'string' || typeof message.sdp !== 'string') return
    const known = sessions.get(message.session)
    if (known) {
      if (known.device === from && known.answer) signal.send(known.answer, from)
      return
    }
    if (answering.has(message.session)) return
    if (!options.wanted()) return refuse(message.session, from, 'off')
    answering.add(message.session)
    // No identity (our server can't be reached): stay silent; the phone uses LiveKit.
    void answer(from, message).catch(() => undefined).finally(() => answering.delete(message.session))
  })

  /** Someone may have lost access: keep only the phones our server still names. */
  const recheck = async (): Promise<void> => {
    const devices = [...new Set([...sessions.values()].map(({ device }) => device))]
    if (!devices.length) return
    try {
      const allowed = new Set(await options.stillAllowed(devices))
      for (const session of [...sessions.values()]) {
        if (devices.includes(session.device) && !allowed.has(session.device)) drop(session)
      }
    } catch (cause) {
      // This iPad itself was removed.
      if ([401, 403].includes((cause as { status?: number }).status ?? 0)) dropAll()
      // Offline: keep what was allowed. Every stream still ends with its grant.
    }
  }
  const recheckTimer = setInterval(() => { void recheck() }, RECHECK_MS)

  const watchTimer = setInterval(() => {
    const now = performance.now()
    for (const session of [...sessions.values()]) {
      if (session.connected && now - session.heardAt > GONE_AFTER_MS) drop(session)
    }
  }, 1_000)

  const dropAll = (): void => { for (const session of [...sessions.values()]) drop(session) }

  return {
    recheck,
    /** Monitoring was switched off, or the page closes. */
    close: (): void => {
      closed = true
      stopListening()
      clearInterval(recheckTimer)
      clearInterval(watchTimer)
      dropAll()
    }
  }
}
export type DirectNursery = ReturnType<typeof createDirectNursery>

/** The description once the browser has found its addresses. On one network that takes moments. */
export const gathered = async (peer: RTCPeerConnection, limit = 1_000): Promise<string> => {
  if (peer.iceGatheringState !== 'complete') {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, limit)
      peer.addEventListener('icegatheringstatechange', () => {
        if (peer.iceGatheringState !== 'complete') return
        clearTimeout(timer)
        resolve()
      })
    })
  }
  return peer.localDescription?.sdp ?? ''
}

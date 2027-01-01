import type { CaptureReport } from '../nurseryStatus'
import { checkGrant, type Identity } from './grant'
import { microphoneLevel, type AudioEnergy } from './microphoneLevel'
import type { PhoneLine } from '../roomControl/nursery'
import { hasAddress, onlyHomeAddresses, routeOf, staysHome } from './localNetwork'
import { inLimit } from '../inLimit'
import { isBusy, TALK_BACK_MS } from '../talk/talkMessages'
import type { CaptureKind, Copy } from '../nurseryCapture'
import { heardServerTime, untilSharedMoment } from '../sharedMinute'
import type { DirectSpeaker } from '../../composables/useRoomSpeaker'
import { createSharperPicture } from './sharperPicture'
import { kindsIn, LINK_CHANNEL, parseMessage, sayApart, type LinkMessage, type NurseryMessage, type PhoneMessage, type Refusal, type Signal } from './messages'

// The nursery's side of direct streaming: answers phones our server vouches
// for, sends each a copy of the camera and microphone, and stops the moment a
// phone is gone, loses its access, or monitoring is switched off.

/** Each phone costs the iPad an encoder of its own. More phones use LiveKit. */
export const MAX_PHONES = 2
/** From the answer until the phone is connected. */
export const CONNECT_LIMIT_MS = 10_000
/** A phone says it is there every second. */
export const GONE_AFTER_MS = 10_000
/** Quiet this long, a phone doesn't talk to the room any more either. */
const TALK_GONE_MS = 3_000
/** Quiet this long, it makes room for another phone that is asking. */
export const YIELD_AFTER_MS = 3_000
/** An older permission may have been withdrawn since: our server is asked again, unless it was lately. */
const RECENT_GRANT_MS = 60_000
/**
 * How often our server is asked who may still watch while someone does, besides
 * whenever something hints at a change. Nothing tells an iPad that direct
 * streaming was switched off, so this is how long a stream may outlive that.
 * Not more often: each time counts towards the site's monthly calls.
 */
export const RECHECK_MS = 60 * 60_000
/** A picture asked for alone may wait this long for the camera, or its answer goes without. */
const CAMERA_FIRST_MS = 3_000
const FIRST_RETRY_MS = 1_000
const LONGEST_RETRY_MS = 5 * 60_000
/** A device is tried again more often: that asks nothing of our server. */
const LONGEST_REOPEN_MS = 30_000
/** Close to what LiveKit is sent at 720p. */
const VIDEO = { maxBitrate: 1_700_000, maxFramerate: 15 }
const AUDIO = { maxBitrate: 48_000 }

export interface DirectNurseryOptions {
  nurseryId: string
  signal: Signal<NurseryMessage, PhoneMessage>
  identity: () => Promise<Identity>
  /** Monitoring is on. Looked at again after every wait. */
  wanted: () => boolean
  /** A copy of the camera or microphone; `gone` if the device stops. Throws if it won't open. */
  openMedia: (kind: CaptureKind, gone: () => void) => Promise<Copy>
  /** Whether trying again after a refusal is sure not to put a prompt on the screen. */
  mayAskAgain: (kind: CaptureKind) => Promise<boolean>
  /** Every device that may watch now, by our server's word. */
  allowed: () => Promise<string[]>
  /** The phones being streamed to, and whether each has all it asked for of the camera and the microphone. */
  onPhones: (devices: string[], complete: boolean, sound: boolean) => void
  /** Plays a parent's voice, for phones that are streamed to. */
  talk?: DirectSpeaker
  /** A phone says something about the room's light. */
  control?: (line: PhoneLine, message: unknown) => void
  /** Whether a sharper picture may be sent where it shows (sharperPicture.ts). */
  sharper?: () => boolean
}

interface Session {
  id: string
  device: string
  peer: RTCPeerConnection
  /** Usually both. The iPhone app has a session for each. */
  asks: CaptureKind[]
  /** Each comes and goes by itself: trouble with the camera must never cost the sound. */
  media: Record<CaptureKind, Copy | null>
  /** Ends the wait before a device is tried again. */
  wake: Partial<Record<CaptureKind, () => void>>
  energy: AudioEnergy | null
  link: RTCDataChannel | null
  answer: NurseryMessage | null
  picture: boolean
  /** It shows the picture larger than the usual one is. */
  detail: boolean
  connected: boolean
  heardAt: number
  /** It was told that a parent can talk here. */
  offersTalk?: boolean
  timers: { connect?: ReturnType<typeof setTimeout>; grant?: ReturnType<typeof setTimeout> }
}

export const createDirectNursery = (options: DirectNurseryOptions) => {
  const { nurseryId, signal } = options
  const sessions = new Map<string, Session>()
  /** Never answered again, or an old offer could be sent a second time. */
  const ended = new Set<string>()
  let closed = false
  /** Nobody has tapped Allow for the microphone yet. */
  let microphoneAsks = false
  /** Sent in the microphone's place while a parent talks here (talkSpeaker.ts). */
  let standIn: MediaStreamTrack | null = null
  /** How often that has changed. */
  let standIns = 0

  const report = (): void => {
    const streamed = [...sessions.values()].filter(({ media }) => media.audio || media.video)
    options.onPhones([...new Set(streamed.map(({ device }) => device))], streamed.length > 0 && streamed.every(({ asks, media }) => asks.every(kind => media[kind])),
      streamed.some(({ media, connected }) => connected && media.audio))
  }

  const drop = (session: Session, tell = true): void => {
    if (sessions.get(session.id) !== session) return
    sessions.delete(session.id)
    ended.add(session.id)
    options.talk?.gone(session.id)
    clearTimeout(session.timers.connect)
    clearTimeout(session.timers.grant)
    if (tell) {
      try {
        if (session.link?.readyState === 'open') session.link.send(JSON.stringify({ type: 'bye' } satisfies LinkMessage))
      } catch {
        // Already closing. The phone hears it from the service, or misses the sound.
      }
      signal.send({ type: 'bye', session: session.id })
    }
    // Off first: closing the connection must never keep the camera on.
    for (const kind of ['audio', 'video'] as const) {
      session.media[kind]?.giveBack()
      session.media[kind] = null
    }
    session.peer.close()
    // Whatever still waits to open one finds the session gone, and stops.
    for (const wake of Object.values(session.wake)) wake()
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
      ...senders(session, 'audio').map(sender => sender.replaceTrack(session.media.audio ? standIn ?? session.media.audio.track : null)),
      ...senders(session, 'video').map(sender => sender.replaceTrack(session.picture ? session.media.video?.track ?? null : null))
    ])
  }

  /** False if it is no longer wanted. */
  const openMedia = async (session: Session, kind: CaptureKind): Promise<boolean> => {
    let copy: Copy | null = null
    copy = await options.openMedia(kind, () => {
      // Another camera was chosen, or the system took one away: open it afresh.
      if (!copy || session.media[kind] !== copy) return
      session.media[kind] = null
      copy.giveBack()
      report()
      void sendTracks(session).catch(() => undefined)
      void reopen(session, kind)
    })
    if (sessions.get(session.id) !== session || !options.wanted()) {
      copy.giveBack()
      drop(session)
      return false
    }
    session.media[kind] = copy
    return true
  }

  const timesOpened: Record<CaptureKind, number> = { audio: 0, video: 0 }

  // Without the microphone the phone hears nothing meanwhile, and moves to
  // LiveKit by itself. Without the camera it still hears the room.
  const reopen = async (session: Session, kind: CaptureKind): Promise<void> => {
    for (let wait = FIRST_RETRY_MS; sessions.get(session.id) === session; wait = Math.min(LONGEST_REOPEN_MS, wait * 2)) {
      const before = timesOpened[kind]
      try {
        if (await openMedia(session, kind)) {
          await sendTracks(session).catch(() => undefined)
          report()
        }
        return
      } catch (cause) {
        if (!options.wanted()) return drop(session)
        // Asking again after a refusal could put a prompt up in the night.
        const refused = ['NotAllowedError', 'SecurityError'].includes(String((cause as { name?: unknown } | null)?.name))
        const mayRetry = !refused || await options.mayAskAgain(kind)
        if (!mayRetry && kind === 'audio') return drop(session)
        // Gone, or opened for someone else, while that was being found out.
        if (sessions.get(session.id) !== session) return
        if (!mayRetry && timesOpened[kind] !== before) continue
        // Until it opens for anyone, after a tap on Allow for example.
        let timer: ReturnType<typeof setTimeout> | undefined
        await new Promise<void>(resolve => {
          session.wake[kind] = resolve
          if (mayRetry) timer = setTimeout(resolve, wait)
        })
        clearTimeout(timer)
        delete session.wake[kind]
      }
    }
  }

  const hear = async (session: Session, data: unknown): Promise<void> => {
    const message = parseMessage<LinkMessage>(data)
    session.heardAt = performance.now()
    if (message?.type === 'here') session.detail = message.detail === true
    if (message?.type === 'here' && session.picture !== (message.picture === true)) {
      // Nobody sees it: don't keep encoding it.
      session.picture = message.picture === true
      await sendTracks(session)
    } else if (message?.type === 'grant') {
      const { publicKey, now } = await options.identity()
      const fingerprint = await grantedTo.get(session)
      const grant = await checkGrant(message.grant, { publicKey, kind: 'member', nursery: nurseryId, device: session.device, session: session.id, fingerprint, now: now() })
      if (grant && sessions.get(session.id) === session) endWith(session, grant.exp, now())
    } else if (message?.type === 'control') {
      options.control?.({ id: session.id, device: session.device, say: reply => sayTo(session, reply) }, message)
    } else if (message?.type === 'bye') {
      drop(session, false)
    } else if (message?.type === 'talk-offer' || message?.type === 'talk-end') {
      if (session.connected && sessions.get(session.id) === session && options.wanted()) options.talk?.hear({ session: session.id, say: answer => sayTo(session, answer) }, message)
    }
  }
  const sayTo = (session: Session, message: LinkMessage): boolean => {
    try {
      if (sessions.get(session.id) !== session || session.link?.readyState !== 'open') return false
      session.link.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }
  /** The certificate each session was allowed for. */
  const grantedTo = new WeakMap<Session, string>()

  const refuse = (session: string, reason: Refusal): void => {
    signal.send({ type: 'refused', session, reason })
  }

  const answer = async (device: string, offer: Extract<PhoneMessage, { type: 'offer' }>): Promise<void> => {
    const own = await options.identity()
    const grant = await checkGrant(offer.grant, { publicKey: own.publicKey, kind: 'member', nursery: nurseryId, device, session: offer.session, sdp: offer.sdp, now: own.now() })
    // One from before our server left this phone out proves nothing any more.
    if (!grant || (latest && !latest.devices.has(device) && grant.at <= latest.at)) return refuse(offer.session, 'grant')
    if (closed || !options.wanted()) return refuse(offer.session, 'off')
    if (microphoneAsks) return refuse(offer.session, 'camera')
    if (sessions.has(offer.session)) return
    const asks = kindsIn(offer.sdp)
    if (!asks.length) return refuse(offer.session, 'grant')
    // A phone that asks again has lost its last connection, whatever this end thinks.
    for (const other of [...sessions.values()]) {
      if (other.device === device && other.asks.some(kind => asks.includes(kind))) drop(other, false)
    }
    const others = (): string[] => [...new Set([...sessions.values()].map(session => session.device))].filter(other => other !== device)
    if (others().length >= MAX_PHONES) {
      const of = (phone: string): Session[] => [...sessions.values()].filter(session => session.device === phone)
      const quiet = others().find(phone => of(phone).every(({ connected, heardAt }) => connected && performance.now() - heardAt > YIELD_AFTER_MS))
      if (quiet) of(quiet).forEach(session => drop(session))
    }
    if (others().length >= MAX_PHONES) return refuse(offer.session, 'full')

    const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', certificates: [own.certificate] })
    const session: Session = {
      id: offer.session, device, peer, asks, media: { audio: null, video: null }, wake: {}, energy: null, link: null, answer: null, picture: true, detail: false, connected: false, heardAt: performance.now(), timers: {}
    }
    sessions.set(session.id, session)
    grantedTo.set(session, grant.fingerprint)
    endWith(session, grant.exp, own.now())
    if (own.now() - grant.at > RECENT_GRANT_MS && performance.now() - recheckedAt > RECHECK_MS) void recheck()
    const here = (): boolean => sessions.get(session.id) === session
    try {
      // Before the answer: with the microphone on, a browser gives its real address
      // instead of a stand-in name that some routers don't pass on.
      if (asks.includes('audio')) {
        try {
          if (!await openMedia(session, 'audio')) return
        } catch {
          refuse(session.id, 'camera')
          return drop(session, false)
        }
        report()
      }
      if (asks.includes('video')) {
        // Joins in when it is ready, or whenever it works again.
        const opened = reopen(session, 'video')
        if (!asks.includes('audio')) {
          let timer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([opened, new Promise<void>(resolve => { timer = setTimeout(resolve, CAMERA_FIRST_MS) })])
          clearTimeout(timer)
          if (!here()) return
        }
      }
      peer.ondatachannel = ({ channel }) => {
        if (channel.label !== LINK_CHANNEL || session.link) return
        session.link = channel
        channel.onmessage = ({ data }) => { void hear(session, data).catch(() => undefined) }
      }
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'failed' || peer.connectionState === 'closed') return drop(session, false)
        if (peer.connectionState !== 'connected' || session.connected) return
        session.connected = true
        report()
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
          if (parameters.encodings?.[0]) Object.assign(parameters.encodings[0], limits, kind === 'audio' && options.sharper?.() ? { priority: 'high' } : {})
          await sender.setParameters(parameters).catch(() => undefined)
        }
      }
      const sdp = onlyHomeAddresses(await gathered(peer))
      if (!here()) return
      if (!hasAddress(sdp)) return drop(session)
      session.answer = { type: 'answer', session: session.id, sdp: asks.length === 1 ? sayApart(sdp) : sdp, grant: own.grant }
      signal.send(session.answer)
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
      if (known.device === from && known.answer) signal.send(known.answer)
      return
    }
    if (answering.has(message.session)) return
    if (ended.has(message.session)) return refuse(message.session, 'grant')
    if (!options.wanted()) return refuse(message.session, 'off')
    answering.add(message.session)
    // No identity (our server can't be reached): stay silent; the phone uses LiveKit.
    void answer(from, message).catch(() => undefined).finally(() => answering.delete(message.session))
  })

  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let recheckedAt = -Infinity
  /** Whom our server last named, and its time by then. */
  let latest: { devices: Set<string>; at: number } | null = null
  let recheckTimer: ReturnType<typeof setTimeout> | undefined
  /** Every iPad at the same moment (sharedMinute.ts). */
  const recheckOnTheHour = (): void => {
    clearTimeout(recheckTimer)
    if (closed) return
    recheckTimer = setTimeout(() => {
      recheckOnTheHour()
      void recheck()
    }, untilSharedMoment(RECHECK_MS))
  }
  const allow = async (devices: string[], asked = [...sessions.values()]): Promise<void> => {
    clearTimeout(retryTimer)
    recheckedAt = performance.now()
    const allowed = new Set(devices)
    for (const session of asked) if (!allowed.has(session.device)) drop(session)
    const own = await options.identity().catch(() => null)
    if (!own) return
    latest = { devices: allowed, at: own.now() - (performance.now() - recheckedAt) }
    heardServerTime(own.now())
    recheckOnTheHour()
  }
  /** Someone may have lost access: keep only the phones our server still names. */
  const recheck = async (retryIn = FIRST_RETRY_MS): Promise<void> => {
    clearTimeout(retryTimer)
    const asked = [...sessions.values()]
    if (closed || !asked.length) return
    try {
      void allow(await options.allowed(), asked)
    } catch (cause) {
      // This iPad itself was removed, or its nursery was.
      if ([401, 403, 404, 410].includes((cause as { status?: number }).status ?? 0)) return dropAll()
      // Offline, for example: home Wi-Fi goes on without internet, but not for
      // ever. Ask until it is answered; a stream that isn't vouched for again
      // ends with its grant, 12 hours at most after our server signed it.
      if (closed) return
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => { void recheck(Math.min(LONGEST_RETRY_MS, retryIn * 2)) }, retryIn)
    }
  }
  recheckOnTheHour()

  // Once encoded, a dead microphone sounds almost like a very quiet room. Only
  // this end can tell them apart.
  const sayLevel = async (session: Session): Promise<void> => {
    if (!session.asks.includes('audio')) {
      if (session.link?.readyState === 'open') session.link.send(JSON.stringify({ type: 'picture', sent: Boolean(session.media.video) && session.picture } satisfies LinkMessage))
      return
    }
    // What is sent now isn't the microphone.
    if (standIn) return
    const from = standIns
    const said = microphoneLevel(await session.peer.getStats(), session.energy)
    if (from !== standIns) return
    session.energy = said.energy
    if (said.level === null || !session.media.audio || session.link?.readyState !== 'open') return
    session.link.send(JSON.stringify({ type: 'microphone', level: said.level } satisfies LinkMessage))
  }

  const sayTalk = (session: Session): void => {
    const state = options.talk?.state() ?? null
    if (state === null) {
      if (session.offersTalk) sayTo(session, { type: 'talk-off' })
      session.offersTalk = false
      return
    }
    session.offersTalk = true
    sayTo(session, { type: 'talk-ready', busy: isBusy(state), ...(state === 'busy-alive' && { alive: true }), ...(state === 'pause' && { pause: true }) })
  }

  const watchTimer = setInterval(() => {
    const now = performance.now()
    for (const session of [...sessions.values()]) {
      if (session.connected && now - session.heardAt > GONE_AFTER_MS) drop(session)
      else if (session.connected) {
        void sayLevel(session).catch(() => undefined)
        sayTalk(session)
        if (now - session.heardAt > TALK_GONE_MS) options.talk?.gone(session.id)
      }
    }
  }, 1_000)

  const sharper = createSharperPicture({
    on: () => options.sharper?.() === true,
    shown: () => [...sessions.values()].flatMap(session => {
      const { id, device, media, peer, detail } = session
      const [sender] = session.connected && session.picture && media.video ? senders(session, 'video') : []
      return sender ? [{ id, device, copy: media.video!, sender, peer, detail }] : []
    }),
    listeners: () => [...sessions.values()].filter(({ connected, media }) => connected && media.audio)
  })

  const dropAll = (): void => { for (const session of [...sessions.values()]) drop(session) }

  return {
    /** This device opened, for whoever asked: phones waiting for it try again now. */
    opened: (kind: CaptureKind): void => {
      timesOpened[kind]++
      for (const { wake } of [...sessions.values()]) wake[kind]?.()
    },
    /** While a parent talks here, every phone is sent this instead of the microphone. Null: the microphone again. */
    muffle: async (instead: MediaStreamTrack | null): Promise<void> => {
      standIn = instead
      standIns++
      // Nothing measured so far is about what is sent from here on.
      for (const session of sessions.values()) session.energy = null
      await Promise.all([...sessions.values()].map(session => (instead ? sendTracks(session) : inLimit(sendTracks(session), TALK_BACK_MS, () => undefined)).catch(cause => {
        // A phone must never be left with it: it connects anew.
        if (!instead) return drop(session)
        throw cause
      })))
    },
    /** The microphone itself, whatever phones are sent just now. */
    microphone: (): MediaStreamTrack | null => [...sessions.values()].find(({ connected, media }) => connected && media.audio)?.media.audio?.track ?? null,
    /** At once: phones must know before what they hear changes, and not wait for the next second after. */
    sayTalk: (): void => { for (const session of sessions.values()) if (session.connected) sayTalk(session) },
    recheck: (): void => { void recheck() },
    /** Our server named the phones that may watch now, without being asked. */
    allow: (devices: string[]): void => { void allow(devices) },
    /** Why the picture or sound is missing. */
    tell: (capture: CaptureReport): void => {
      for (const { link } of sessions.values()) {
        try {
          if (link?.readyState === 'open') link.send(JSON.stringify({ type: 'capture', capture } satisfies LinkMessage))
        } catch {
          // Closing.
        }
      }
    },
    /**
     * Opening the microphone waits for somebody to tap Allow here, or no longer. A phone not yet connected
     * can't be told why on this path, so it goes to LiveKit now and hears it there.
     */
    asking: (now: boolean): void => {
      microphoneAsks = now
      if (now) for (const session of [...sessions.values()]) {
        if (session.answer || session.media.audio) continue
        refuse(session.id, 'camera')
        drop(session, false)
      }
    },
    /** Monitoring was switched off, or the page closes. */
    close: (): void => {
      closed = true
      stopListening()
      clearTimeout(recheckTimer)
      clearTimeout(retryTimer)
      clearInterval(watchTimer)
      sharper.stop()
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

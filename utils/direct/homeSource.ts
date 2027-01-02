import { createDirectLink, LINK_LIMIT_MS, type DirectLink, type LinkEnd } from './phone'
import { isDirectOff, type Identity } from './grant'
import type { NurseryMessage, PhoneMessage, Presence, Signal } from './messages'
import type { RoomSource, RoomSourceEvents, RoomTrack } from '../roomSource'
import { createArrival, type Trust } from './soundPath'
import { isPageSeen, onPageSeen } from '../pictureWindow'
import { QUARTER_MS, untilSharedMoment } from '../sharedMinute'
import { HomeOnlyError, type OutOfReach } from './homeOnly'

// One room's picture and sound, from the iPad directly while that works and
// through LiveKit while it doesn't. LiveKit is joined only when direct fails,
// and left again once direct has proved itself. Whoever watches sees one
// source, and is told when the sound has to move.
//
// Some families have no LiveKit (`homeOnly`). Their phone goes on trying direct
// alone. One that never got to the room from here is told so and stops. One that
// did, and lost it, never stops: that is a lost room, whatever the reason.

export interface HomeSourceEvents extends RoomSourceEvents {
  /** The sound has stopped and is being moved to the other path; `reconnected` once it is back. */
  switching(): void
  /** Without LiveKit: the iPad is there, but this phone never got to it. This source has ended. */
  outOfReach?(why: OutOfReach): void
  /** Without LiveKit: the service says whether the iPad is there. */
  nursery?(here: boolean): void
}

/** How long direct may take to bring sound before LiveKit is asked as well. */
export const DIRECT_FIRST_MS = 2_500
const LOOK_MS = 100
/** The old path keeps going this long after a move, in case the new one stops at once. */
const OVERLAP_MS = 1_000
/** A direct connection with no sound for this long is replaced. */
const REPLACE_AFTER_MS = 4_000
/** Unless nothing can replace it: without internet, wait for the Wi-Fi to return. */
const GIVE_UP_AFTER_MS = 30_000
/** How long LiveKit may be joined without sound before the page is told the switch is over. */
const SILENT_LIVEKIT_MS = 5_000
const NEED_REPEAT_MS = 5_000
const FIRST_RETRY_MS = 2_000
/**
 * Doubling, so direct is back within twice as long as it was gone, and a phone
 * away from home soon stops trying. Any sign of another network tries at once.
 */
export const LONGEST_RETRY_MS = 30 * 60_000
/** Each try asks our server for a token, which counts towards the site's monthly calls. */
const LONGEST_LIVEKIT_RETRY_MS = 60_000
const GOOD_LIVEKIT_MS = 30_000
/** Without LiveKit there is nothing else to play meanwhile, so direct is tried at least this often. It asks nothing of our server. */
export const LONGEST_HOME_RETRY_MS = 60_000
/** So many tries in a row that the iPad answered, without a way between the two: another network. */
const AWAY_AFTER = 2
/**
 * A family that had no LiveKit may have been given it since. Asked when it is missed, at
 * most this often, and then every quarter of an hour, at the same moment as everything else
 * that asks (sharedMinute.ts). Nothing waits for that answer: direct goes on being tried, and
 * the alarm with it.
 */
export const HOME_ASK_MS = 5 * 60_000
/** The iPad says once a second that it sends no picture, so a pause shorter than this means nothing. */
const PICTURE_STALE_MS = 3_000
/** Not looked at for this long, the app was asleep: what it missed says nothing about the path. */
const ASLEEP_MS = 2_000
/** What direct then gets to bring the picture back. The phone's Wi-Fi may be waking up too. */
const AWAKE_FIRST_MS = 4_000
/** After this long asleep the iPad has let go of it, or is about to (GONE_AFTER_MS). */
const LONG_ASLEEP_MS = 8_000
/** Hints that the network is back come in bunches. */
const HURRY_EVERY_MS = 2_000

export type Path = 'direct' | 'livekit'

export interface HomeSourceOptions {
  nurseryId: string
  signal: Signal<PhoneMessage, NurseryMessage | Presence>
  identity: () => Promise<Identity>
  /** The iPad took the grant, or it was turned down and only a new one will do. */
  grant: (accepted: boolean) => void
  trust: Trust
  pictureWanted: () => boolean
  detailWanted?: () => boolean
  /** Only the picture, which decides the path in the sound's place. The app that shows it sleeps whenever it isn't open. */
  pictureOnly?: boolean
  /** Asks for a token and makes a source from it, not yet joined. */
  liveKit: (events: RoomSourceEvents) => Promise<RoomSource>
  /** Join LiveKit at once instead of giving direct a moment first. */
  liveKitNow: boolean
  /** When our server last said that this family has no LiveKit, by performance.now(); -Infinity: at some earlier visit. Undefined where it has. */
  homeOnlyAt?: number
  /** The room was played before, by another source: from here on it can only be lost. */
  playedBefore?: boolean
  /** Our server said last that the iPad is off. The service itself may take long to notice one that lost its power. */
  nurseryOff?: () => boolean
  /** Told at each move which path plays now. */
  playing: (path: Path) => void
  /** Our server says direct streaming is switched off. It isn't tried again. */
  off: () => void
  /** This source is done, whoever ended it. */
  closed: () => void
}

const refusalStatus = (cause: unknown): boolean => [401, 403, 404, 410].includes((cause as { status?: number } | null)?.status ?? 0)

const directTrack = (mediaStreamTrack: MediaStreamTrack): RoomTrack => {
  const elements = new Set<HTMLMediaElement>()
  const stream = new MediaStream([mediaStreamTrack])
  return {
    kind: mediaStreamTrack.kind as RoomTrack['kind'],
    mediaStreamTrack,
    attach: element => {
      elements.add(element)
      element.srcObject = stream
      if (mediaStreamTrack.kind === 'video') element.muted = true
      void element.play().catch(() => undefined)
    },
    detach: element => {
      for (const each of element ? [element] : [...elements]) {
        elements.delete(each)
        if (each.srcObject === stream) each.srcObject = null
      }
    }
  }
}

export const createHomeSource = (options: HomeSourceOptions, events: HomeSourceEvents): RoomSource => {
  const { trust, signal, pictureOnly = false } = options
  const newArrival = () => createArrival(pictureOnly ? PICTURE_STALE_MS : undefined)
  const now = (): number => performance.now()

  let left = false
  let playing: Path | null = null
  let moving = false
  let link: DirectLink | null = null
  let linkSince = 0
  let arrival = newArrival()
  let retryIn = FIRST_RETRY_MS
  let retryAt = 0
  let liveKit: RoomSource | null = null
  let liveKitJoined = false
  let liveKitSince = 0
  let liveKitWanted = false
  let liveKitArrival = newArrival()
  let liveKitAttempt = 0
  let liveKitFailures = 0
  let noLiveKit = options.homeOnlyAt !== undefined
  let homeOnlyAt = options.homeOnlyAt ?? -Infinity
  let liveKitAt = homeOnlyAt + HOME_ASK_MS
  /** Any sign of change: LiveKit may be tried at once. */
  const liveKitAgain = (): void => {
    liveKitFailures = 0
    liveKitAt = noLiveKit ? homeOnlyAt + HOME_ASK_MS : 0
  }
  let heard = options.playedBefore === true
  /** Tries in a row that the iPad answered, and that still came to nothing. */
  let missed = 0
  /** Whether the iPad is connected to the service. Null: not known. */
  let iPadHere: boolean | null = null
  /** Then it is why nothing plays, and no connection of this phone's: as with LiveKit, joined is joined. */
  const iPadOff = (): boolean => noLiveKit && ((iPadHere === false && signal.open?.() === true) || options.nurseryOff?.() === true)
  /** The page knows, and isn't told again at every try. */
  let toldOff = false
  /** LiveKit ended for good and a new connection replaces it; this source goes on. */
  let rejoining = false
  let leaveOtherAt: number | null = null
  let askedAt = -Infinity
  let startedAt = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  const tracks: Record<Path, RoomTrack[]> = { direct: [], livekit: [] }

  let settle: { resolve: () => void; reject: (cause: unknown) => void } | null = null
  const joined = (): void => { settle?.resolve(); settle = null }

  const arrived = (path: Path, track: RoomTrack): void => {
    tracks[path].push(track)
    if (playing === path) events.track(track)
  }
  const gone = (path: Path, track: RoomTrack): void => {
    tracks[path] = tracks[path].filter(item => item !== track)
    // Told even if it isn't the one playing: letting go twice does no harm.
    events.trackGone(track)
  }

  const play = (path: Path): void => {
    const from = playing
    playing = path
    rejoining = false
    if (from !== path) {
      if (from) for (const track of tracks[from]) events.trackGone(track)
      for (const track of tracks[path]) events.track(track)
      options.playing(path)
    }
    leaveOtherAt = now() + OVERLAP_MS
    if (path === 'direct') {
      trust.started(now())
      heard = true
      missed = 0
    }
    joined()
    if (moving) {
      moving = false
      events.reconnected()
    } else if (from && from !== path) {
      events.moved?.()
    }
  }

  // --- Direct
  const closeLink = (): void => {
    const closing = link
    link = null
    closing?.close()
    for (const track of [...tracks.direct]) gone('direct', track)
    arrival = newArrival()
  }
  // Whatever the reason, LiveKit is next; if this phone has lost its access, it hears so there.
  let off = false
  /** The page can't play what direct brings: LiveKit takes over as soon as its sound is here. */
  let unheard = false
  /** When the iPad showed it can't send them apart. Asking it again would only end the sound, whatever else hints that direct may work. */
  let apartAt = -Infinity
  const linkEnded = (why: LinkEnd, cause?: unknown): void => {
    if (why === 'grant') options.grant(false)
    if (isDirectOff(cause)) {
      off = true
      options.off()
      // Then it may have LiveKit again: our server knows.
      if (noLiveKit) {
        homeOnlyAt = -Infinity
        noLiveKit = false
        liveKitAgain()
      }
    }
    // The iPad ended it while the app slept: only a new one can tell.
    const ended = link
    if (!off && wokeUp()) {
      if (link !== ended) return
      closeLink()
      return openLink()
    }
    link = null
    for (const track of [...tracks.direct]) gone('direct', track)
    arrival = newArrival()
    if (why === 'apart') apartAt = now()
    waitToRetry()
    if (noLiveKit && !off) {
      if (why === 'unreachable' && cause === undefined) missed++
      else if (why !== 'full') missed = 0
      if (!heard && iPadHere) {
        if (why === 'full') return outOfReach('full')
        if (missed >= AWAY_AFTER) return outOfReach('away')
      }
      // The iPad has something to say, or nothing to answer with: the page tells what is known of it.
      if (why !== 'unreachable' && why !== 'grant') joined()
    }
    if (playing === 'direct' && unseen()) return
    if (playing === 'direct') directStopped()
    // Not worth waiting any longer for the first sound.
    if (playing !== 'livekit') needLiveKit()
  }
  const longestRetry = (): number => noLiveKit ? LONGEST_HOME_RETRY_MS : LONGEST_RETRY_MS
  const waitToRetry = (from = now() + Math.min(retryIn, longestRetry())): void => {
    retryAt = from
    retryIn = Math.min(longestRetry(), retryIn * 2)
  }
  const openLink = (): void => {
    if (off || now() - apartAt < LONGEST_RETRY_MS) return
    linkSince = now()
    link = createDirectLink({
      nurseryId: options.nurseryId,
      signal,
      identity: options.identity,
      pictureWanted: options.pictureWanted,
      detailWanted: options.detailWanted,
      pictureOnly,
      track: track => {
        options.grant(true)
        arrived('direct', directTrack(track))
      },
      nurserySays: report => events.nurserySays(report),
      controlSays: message => events.controlSays?.(message),
      ended: linkEnded
    })
    // In place of one that plays, or did while nobody looked.
    if (playing === 'direct' && !moving) events.moved?.()
  }
  const directStopped = (): void => {
    if (moving || (toldOff && iPadOff())) return
    toldOff = false
    trust.failed()
    moving = true
    liveKitAgain()
    if (noLiveKit) events.reconnecting()
    else events.switching()
    // The phone may have left the Wi-Fi, and its line to the service with it.
    signal.check?.()
    needLiveKit()
  }

  // The network may be back: try both paths now instead of sitting out a wait.
  const online = (): void => {
    retryIn = FIRST_RETRY_MS
    hurry()
  }
  let hurriedAt = -Infinity
  const hurry = (): void => {
    const at = now()
    if (left || at - hurriedAt < HURRY_EVERY_MS) return
    hurriedAt = at
    signal.check?.()
    liveKitAgain()
    if (arrival.fresh(at)) return
    // One just begun may be about to work. An older one belongs to the network before.
    if (link && at - linkSince > HURRY_EVERY_MS) closeLink()
    retryAt = at
    if (!link) openLink()
  }
  // An iPad that can't stream directly isn't worth waiting for; once it can, try at once.
  let iPadReady = true
  const stopListening = signal.listen(message => {
    if (message.type !== 'presence') return
    const before = iPadReady
    iPadReady = message.direct
    iPadHere = message.nursery
    if (noLiveKit) events.nursery?.(message.nursery)
    if (noLiveKit && !heard && iPadHere && missed >= AWAY_AFTER) return outOfReach('away')
    // It is also the first word on a new line to the service: with the old one
    // gone, no offer arrived, so a long wait since then means nothing.
    if (iPadReady && (!before || playing === 'livekit')) online()
    else if (!iPadReady && !playing) needLiveKit()
    // Nothing else can play meanwhile.
    else if (iPadReady && noLiveKit && !link) retryAt = now()
  })
  let stopSeen: (() => void) | null = null
  // While the page was away nothing was looked at: look first, then judge.
  const visible = (): void => {
    if (!isPageSeen()) return
    // It may also have gone on in the background, and lost direct there.
    if (!wokeUp() && pictureOnly && playing === 'direct' && !moving && !arrival.fresh(now())) startAfresh()
    setTimeout(online, LOOK_MS * 5)
  }
  // The app's page is frozen while the app isn't open, and the iPad lets go of it
  // meanwhile. Direct gets a moment for that, or every return to the
  // app would ask for LiveKit. By the clock: the browser's own may stand still.
  let lookedAt = Date.now()
  let graceUntil = -Infinity
  const wokeUp = (): boolean => {
    const slept = Date.now() - lookedAt
    lookedAt = Date.now()
    if (!pictureOnly || slept < ASLEEP_MS) return false
    if (playing !== 'direct' || moving) return false
    if (slept >= LONG_ASLEEP_MS) startAfresh()
    else graceUntil = now() + AWAKE_FIRST_MS
    return true
  }
  const startAfresh = (): void => {
    graceUntil = now() + AWAKE_FIRST_MS
    signal.check?.()
    closeLink()
    openLink()
  }
  /** A picture that nobody sees isn't worth moving to LiveKit. */
  const unseen = (): boolean => pictureOnly && !options.pictureWanted()

  // --- LiveKit
  const needLiveKit = (): void => {
    if (left) return
    liveKitWanted = true
    // It joins once someone does.
    if (unseen()) return
    if (!noLiveKit && now() - askedAt >= NEED_REPEAT_MS * 2 ** Math.min(liveKitFailures, 6) && !liveKitJoined) {
      askedAt = now()
      signal.send({ type: 'need-livekit' })
    }
    if (liveKitAttempt || now() < liveKitAt) return
    void joinLiveKit()
  }
  const closeLiveKit = (): void => {
    liveKitWanted = false
    liveKitAttempt = 0
    liveKitJoined = false
    const closing = liveKit
    liveKit = null
    closing?.leave()
    for (const track of [...tracks.livekit]) gone('livekit', track)
    liveKitArrival = newArrival()
  }
  const liveKitFailed = (): void => {
    liveKitFailures++
    liveKitAt = now() + Math.min(LONGEST_LIVEKIT_RETRY_MS, 1_000 * 2 ** (liveKitFailures - 1))
  }
  let attempts = 0
  const joinLiveKit = async (): Promise<void> => {
    const attempt = liveKitAttempt = ++attempts
    const current = (): boolean => liveKitAttempt === attempt && !left
    let opened: RoomSource | null = null
    try {
      opened = await options.liveKit({
        track: track => { if (current()) arrived('livekit', track) },
        trackGone: track => gone('livekit', track),
        reconnecting: () => {
          if (!current() || playing !== 'livekit' || moving) return
          moving = true
          events.reconnecting()
        },
        reconnected: () => {
          // It moved to another network, perhaps the home one. Safari has no event for that.
          hurry()
          if (!current() || playing !== 'livekit') return
          moving = false
          events.reconnected()
        },
        lost: () => { if (current()) liveKitLost() },
        nurserySays: report => { if (current()) events.nurserySays(report) },
        controlSays: message => { if (current()) events.controlSays?.(message) },
        someoneLeft: () => { if (current()) events.someoneLeft() },
        renamed: name => { if (current()) events.renamed(name) }
      })
      if (!current()) return opened.leave()
      noLiveKit = false
      liveKit = opened
      await opened.join()
      if (!current()) return opened.leave()
      liveKitJoined = true
      liveKitSince = now()
      // The internet works, so the service may too, and with it direct.
      signal.check?.()
      retryAt = Math.min(retryAt, now() + FIRST_RETRY_MS)
      // As with LiveKit alone, joined is joined: the iPad may be off.
      if (!playing) play('livekit')
    } catch (cause) {
      opened?.leave()
      if (!current()) return
      liveKit = null
      liveKitAttempt = 0
      if (cause instanceof HomeOnlyError) {
        // Neither, it says. Something is being changed there: start over in a while.
        if (off) return fail(cause)
        // An answer, and no failure: direct is all there is, and goes on being tried.
        noLiveKit = true
        homeOnlyAt = now()
        liveKitFailures = 0
        liveKitAt = now() + untilSharedMoment(QUARTER_MS)
        retryAt = Math.min(retryAt, now() + longestRetry())
        return
      }
      liveKitFailed()
      // Once it has played, keep trying both. A new source would only ask our
      // server for more.
      if (refusalStatus(cause) || (!playing && settle)) fail(cause)
    }
  }
  const liveKitLost = (): void => {
    // Joining only to be lost again must not turn into a stream of new tokens.
    if (liveKitJoined && now() - liveKitSince >= GOOD_LIVEKIT_MS) liveKitFailures = 0
    liveKitFailed()
    closeLiveKit()
    if (playing !== 'livekit') {
      liveKitWanted = moving
      return
    }
    if (arrival.fresh(now())) return play('direct')
    rejoining = true
    liveKitWanted = true
    if (moving) return
    moving = true
    events.reconnecting()
  }

  const outOfReach = (why: OutOfReach): void => {
    if (left) return
    events.outOfReach?.(why)
    leave()
  }
  /** Neither path is left: whoever watches starts again with a new source. */
  const fail = (cause: unknown): void => {
    if (left) return
    const waiting = settle
    settle = null
    leave()
    if (waiting) waiting.reject(cause)
    else events.lost()
  }

  // --- Ten times a second: did sound really arrive, and is this still the path to play?
  const look = async (): Promise<void> => {
    wokeUp()
    const [from, over] = [link, liveKit]
    const slow = <T>(asked: Promise<T> | undefined): Promise<T | null> => Promise.race([
      asked?.catch(() => null) ?? null,
      new Promise<null>(resolve => setTimeout(() => resolve(null), LOOK_MS * 2))
    ])
    const [direct, bytes] = await Promise.all([slow(from?.arrived()), slow(pictureOnly ? over?.pictureBytes?.() : over?.soundBytes())])
    if (left) return
    const at = now()
    if (from === link) arrival.record(at, direct)
    if (over === liveKit) liveKitArrival.record(at, bytes === null ? null : { packets: bytes, samples: null })
    // The family may lose LiveKit while the phone is away: this room is lost then, too.
    if (playing === 'livekit' && liveKitArrival.fresh(at)) heard = true
    decide(at)
  }

  const decide = (at: number): void => {
    if (unheard && !off) {
      // Direct goes on until then: it still tells the page that the room is well.
      if (playing === 'direct' && liveKitArrival.fresh(at)) play('livekit')
      if (playing === 'livekit') {
        off = true
        closeLink()
      } else {
        needLiveKit()
      }
    }
    const directFresh = arrival.fresh(at)
    if (directFresh && arrival.steadyFor(at) >= trust.hold()) {
      if (playing !== 'direct' || moving) play('direct')
      else if (liveKitWanted && !unheard) leaveOtherAt ??= at + OVERLAP_MS
      retryIn = FIRST_RETRY_MS
      trust.settle(at)
    } else if (playing === 'direct') {
      if (directFresh) toldOff = false
      if (!directFresh) {
        if (at >= graceUntil && !unseen()) directStopped()
        if (moving && iPadOff()) {
          moving = false
          toldOff = true
          events.reconnected()
        }
      } else if (moving && !liveKitArrival.fresh(at)) {
        // Back before LiveKit was there. LiveKit still comes, and stays ready
        // until direct has been steady for a while.
        moving = false
        events.reconnected()
      }
      // With nothing from LiveKit either, stop saying Switching: the page then
      // says what is missing, as it does for LiveKit alone.
      const waited = liveKitJoined && at - liveKitSince >= SILENT_LIVEKIT_MS
      if (moving && (liveKitArrival.fresh(at) || (waited && !directFresh))) play('livekit')
    } else if (directFresh && !liveKitArrival.fresh(at)) {
      // Not trusted yet, but better than silence.
      play('direct')
    }

    // LiveKit is joined and brings nothing, so direct is all there is: once it has
    // been back, the next gap starts with a short wait again, trusted or not.
    if (directFresh && liveKitJoined && at - liveKitSince >= SILENT_LIVEKIT_MS && !liveKitArrival.fresh(at)) retryIn = FIRST_RETRY_MS

    if (rejoining && playing === 'livekit' && liveKitJoined && (liveKitArrival.fresh(at) || at - liveKitSince >= SILENT_LIVEKIT_MS)) play('livekit')

    if (leaveOtherAt !== null && at >= leaveOtherAt) {
      leaveOtherAt = null
      // Direct that isn't trusted yet plays only because LiveKit is silent. Left
      // now, LiveKit would need a new token at every gap.
      if (playing === 'direct' && !moving && !unheard && arrival.steadyFor(at) >= trust.hold()) closeLiveKit()
    }
    if (!playing && at - startedAt >= DIRECT_FIRST_MS) {
      needLiveKit()
      // As with LiveKit, joined is joined: the iPad may be off.
      if (iPadOff()) joined()
    }
    if (liveKitWanted) needLiveKit()

    if (link) {
      const quiet = at - Math.max(linkSince, arrival.lastAt() ?? 0)
      const arrivedOnce = arrival.lastAt() !== null
      const replaceable = liveKitJoined || (signal.open?.() ?? false)
      const limit = !arrivedOnce ? LINK_LIMIT_MS + REPLACE_AFTER_MS : replaceable ? REPLACE_AFTER_MS : GIVE_UP_AFTER_MS
      if (quiet > limit && at >= graceUntil) {
        closeLink()
        // One that did work: with nothing else playing, don't wait to try another.
        waitToRetry(arrivedOnce && !liveKitJoined ? at : undefined)
      }
    } else if (at >= retryAt) {
      openLink()
    }
  }

  const run = async (): Promise<void> => {
    const began = now()
    await look()
    if (!left) timer = setTimeout(() => { void run() }, Math.max(0, LOOK_MS - (now() - began)))
  }

  const leave = (): void => {
    if (left) return
    left = true
    window.removeEventListener('online', online)
    stopSeen?.()
    if (timer) clearTimeout(timer)
    stopListening()
    settle?.resolve()
    settle = null
    closeLink()
    closeLiveKit()
    options.closed()
  }

  return {
    join: () => new Promise<void>((resolve, reject) => {
      settle = { resolve, reject }
      startedAt = now()
      window.addEventListener('online', online)
      stopSeen = onPageSeen(visible)
      openLink()
      if (options.liveKitNow) needLiveKit()
      void run()
    }),
    leave,
    setPictureWanted: wanted => {
      link?.pictureChanged()
      liveKit?.setPictureWanted(wanted)
    },
    tell: message => (playing === 'direct' ? link?.tell(message) : liveKit?.tell?.(message)) ?? false,
    microphoneLevel: () => playing === 'direct' ? link?.microphoneLevel() ?? null : null,
    direct: () => playing === 'direct',
    talk: () => (playing === 'direct' ? link?.talk() : liveKitJoined ? liveKit?.talk?.() : null) ?? null,
    soundEnergy: async () => playing === 'direct' ? await link?.soundEnergy() ?? null : null,
    leaveDirect: () => {
      if (left || pictureOnly || noLiveKit || playing !== 'direct') return false
      unheard = true
      return true
    },
    stayDirect: () => {
      if (left || !unheard || off || playing !== 'direct') return
      unheard = false
      // Asked for only because of that. While direct is in trouble of its own, it stays ready.
      if (!moving && arrival.fresh(now()) && arrival.steadyFor(now()) >= trust.hold()) closeLiveKit()
    },
    soundBytes: async () => await (playing === 'direct' ? link : liveKit)?.soundBytes() ?? null,
    pictureBytes: async () => await (playing === 'direct' ? link : liveKit)?.pictureBytes?.() ?? null
  }
}

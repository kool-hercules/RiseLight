import { createDirectLink, LINK_LIMIT_MS, type DirectLink, type LinkEnd } from './phone'
import { isDirectOff, type Identity } from './grant'
import type { NurseryMessage, PhoneMessage, Presence, Signal } from './messages'
import type { RoomSource, RoomSourceEvents, RoomTrack } from '../roomSource'
import { createArrival, type Trust } from './soundPath'

// One room's picture and sound, from the iPad directly while that works and
// through LiveKit while it doesn't. LiveKit is joined only when direct fails,
// and left again once direct has proved itself. Whoever watches sees one
// source, and is told when the sound has to move.

export interface HomeSourceEvents extends RoomSourceEvents {
  /** The sound has stopped and is being moved to the other path; `reconnected` once it is back. */
  switching(): void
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
/**
 * The waits between those tries start over each time direct stops or the network
 * may be back. While tokens keep failing that could be every few seconds, so only
 * this often in a row, and once more for every such while that has passed.
 */
const FRESH_WAITS = 15
const FRESH_WAITS_EVERY_MS = 5 * 60_000
/** Beyond that, direct that ran for this long and stops still gets one try at once and another soon: it may be gone for good. */
const DIRECT_RAN_MS = 2_500
const SOON_MS = 2_500
/** And any other hint doesn't bring the next try closer to the last one than this. */
const HINTED_RETRY_MS = 20_000
/** A token normally takes well under this. */
const TOKEN_LATE_MS = 2_000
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
  /** Only the picture, which decides the path in the sound's place. The app that shows it sleeps whenever it isn't open. */
  pictureOnly?: boolean
  /** Asks for a token and makes a source from it, not yet joined. */
  liveKit: (events: RoomSourceEvents) => Promise<RoomSource>
  /** Join LiveKit at once instead of giving direct a moment first. */
  liveKitNow: boolean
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
  let liveKitAt = 0
  /** Since when a token has been asked for; null while none is. */
  let tokenSince: number | null = null
  let liveKitAskedAt = -Infinity
  let freshWaits = FRESH_WAITS
  let freshWaitsAt = now()
  let trySoon = false
  /** How long direct had run without a break when it was last heard. */
  let directRan = 0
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
    if (path === 'direct') trust.started(now())
    joined()
    if (moving) {
      moving = false
      events.reconnected()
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
  /** When the iPad showed it can't send them apart. Asking it again would only end the sound, whatever else hints that direct may work. */
  let apartAt = -Infinity
  const linkEnded = (why: LinkEnd, cause?: unknown): void => {
    if (why === 'grant') options.grant(false)
    if (isDirectOff(cause)) {
      off = true
      options.off()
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
    retryAt = now() + retryIn
    retryIn = Math.min(LONGEST_RETRY_MS, retryIn * 2)
    if (playing === 'direct' && unseen()) return
    if (playing === 'direct') directStopped()
    // Not worth waiting any longer for the first sound.
    if (playing !== 'livekit') needLiveKit()
  }
  const openLink = (): void => {
    if (off || now() - apartAt < LONGEST_RETRY_MS) return
    linkSince = now()
    link = createDirectLink({
      nurseryId: options.nurseryId,
      signal,
      identity: options.identity,
      pictureWanted: options.pictureWanted,
      pictureOnly,
      track: track => {
        options.grant(true)
        arrived('direct', directTrack(track))
      },
      nurserySays: report => events.nurserySays(report),
      ended: linkEnded
    })
  }
  const directStopped = (): void => {
    if (moving) return
    trust.failed()
    moving = true
    // Asked before the break, on a network that may be gone: don't wait for that one.
    if (tokenSince !== null && now() - tokenSince > TOKEN_LATE_MS) {
      liveKitAttempt = 0
      tokenSince = null
      liveKitFailed()
    }
    hastenLiveKit(directRan >= DIRECT_RAN_MS)
    events.switching()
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
    hastenLiveKit()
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
    // It is also the first word on a new line to the service: with the old one
    // gone, no offer arrived, so a long wait since then means nothing.
    if (iPadReady && (!before || playing === 'livekit')) online()
    else if (!iPadReady && !playing) needLiveKit()
  })
  // While the page was away nothing was looked at: look first, then judge.
  const visible = (): void => {
    if (document.visibilityState !== 'visible') return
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
  const unseen = (): boolean => pictureOnly && document.visibilityState === 'hidden'

  // --- LiveKit
  /** There is reason to try at once. `gone`: direct ran, and has stopped. */
  const hastenLiveKit = (gone = false): void => {
    if (!liveKitFailures) return
    const at = now()
    freshWaits = Math.min(FRESH_WAITS, freshWaits + (at - freshWaitsAt) / FRESH_WAITS_EVERY_MS)
    freshWaitsAt = at
    if (freshWaits >= 1) {
      freshWaits--
      liveKitAt = liveKitFailures = 0
    } else if (gone) {
      liveKitAt = 0
      trySoon = true
    } else liveKitAt = Math.min(liveKitAt, liveKitAskedAt + HINTED_RETRY_MS)
  }
  const needLiveKit = (): void => {
    if (left) return
    liveKitWanted = true
    // It joins once someone does.
    if (unseen()) return
    if (now() - askedAt >= NEED_REPEAT_MS * 2 ** Math.min(liveKitFailures, 6) && !liveKitJoined) {
      askedAt = now()
      signal.send({ type: 'need-livekit' })
    }
    if (liveKitAttempt || now() < liveKitAt) return
    void joinLiveKit()
  }
  const closeLiveKit = (): void => {
    // Joining only to be lost again must not turn into a stream of new tokens.
    if (liveKitJoined && now() - liveKitSince >= GOOD_LIVEKIT_MS) {
      liveKitFailures = 0
      freshWaits = FRESH_WAITS
    }
    liveKitWanted = false
    liveKitAttempt = 0
    tokenSince = null
    liveKitJoined = false
    const closing = liveKit
    liveKit = null
    closing?.leave()
    for (const track of [...tracks.livekit]) gone('livekit', track)
    liveKitArrival = newArrival()
  }
  const liveKitFailed = (): void => {
    liveKitFailures++
    liveKitAt = now() + Math.min(trySoon ? SOON_MS : LONGEST_LIVEKIT_RETRY_MS, 1_000 * 2 ** (liveKitFailures - 1))
    trySoon = false
  }
  let attempts = 0
  const joinLiveKit = async (): Promise<void> => {
    const attempt = liveKitAttempt = ++attempts
    const current = (): boolean => liveKitAttempt === attempt && !left
    let opened: RoomSource | null = null
    tokenSince = liveKitAskedAt = now()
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
        someoneLeft: () => { if (current()) events.someoneLeft() },
        renamed: name => { if (current()) events.renamed(name) }
      })
      if (!current()) return opened.leave()
      tokenSince = null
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
      tokenSince = null
      liveKitFailed()
      // Once it has played, keep trying both. A new source would only ask our
      // server for more.
      if (refusalStatus(cause) || !playing) fail(cause)
    }
  }
  const liveKitLost = (): void => {
    closeLiveKit()
    liveKitFailed()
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
    decide(at)
  }

  const decide = (at: number): void => {
    const directFresh = arrival.fresh(at)
    if (directFresh) directRan = arrival.steadyFor(at)
    if (directFresh && arrival.steadyFor(at) >= trust.hold()) {
      if (playing !== 'direct' || moving) play('direct')
      else if (liveKitWanted) leaveOtherAt ??= at + OVERLAP_MS
      retryIn = FIRST_RETRY_MS
      trust.settle(at)
    } else if (playing === 'direct') {
      if (!directFresh) {
        if (at >= graceUntil && !unseen()) directStopped()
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
      if (playing === 'direct' && !moving && arrival.steadyFor(at) >= trust.hold()) closeLiveKit()
    }
    if (!playing && at - startedAt >= DIRECT_FIRST_MS) needLiveKit()
    if (liveKitWanted) needLiveKit()

    if (link) {
      const quiet = at - Math.max(linkSince, arrival.lastAt() ?? 0)
      const heard = arrival.lastAt() !== null
      const replaceable = liveKitJoined || (signal.open?.() ?? false)
      const limit = !heard ? LINK_LIMIT_MS + REPLACE_AFTER_MS : replaceable ? REPLACE_AFTER_MS : GIVE_UP_AFTER_MS
      if (quiet > limit && at >= graceUntil) {
        closeLink()
        // One that did work: with nothing else playing, don't wait to try another.
        retryAt = heard && !liveKitJoined ? at : at + retryIn
        retryIn = Math.min(LONGEST_RETRY_MS, retryIn * 2)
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
    document.removeEventListener('visibilitychange', visible)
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
      document.addEventListener('visibilitychange', visible)
      openLink()
      if (options.liveKitNow) needLiveKit()
      void run()
    }),
    leave,
    // A direct track plays in the viewer's own element, which the viewer starts.
    startAudio: async () => { await liveKit?.startAudio() },
    setPictureWanted: wanted => {
      link?.pictureChanged()
      liveKit?.setPictureWanted(wanted)
    },
    microphoneLevel: () => playing === 'direct' ? link?.microphoneLevel() ?? null : null,
    soundBytes: async () => await (playing === 'direct' ? link : liveKit)?.soundBytes() ?? null,
    pictureBytes: async () => await (playing === 'direct' ? link : liveKit)?.pictureBytes?.() ?? null
  }
}

import type { LocalAudioTrack, LocalVideoTrack } from 'livekit-client'
import { isSilent } from './silentSound'

// The one owner of the nursery's camera and microphone while they are sent to
// more than one place: LiveKit, and phones streaming directly on the home
// Wi-Fi. A device is opened once, always with the owner's settings. Everyone
// who sends it gets a copy, and it is turned off when the last copy is given back.
//
// Copies, because whoever sends a track may also stop it: LiveKit stops the
// tracks it was given when its room closes, and a shared one would go silent
// for every direct phone, still connected, at that moment.

export type CaptureKind = 'audio' | 'video'

/** Always as if the iPad lay on its side: Safari turns the picture by itself. */
export interface CameraShape { width: number; height: number; frameRate: number }
/** As useMonitorPublisher.ts opens the camera. */
export const USUAL_SHAPE: CameraShape = { width: 1280, height: 720, frameRate: 15 }

export interface Copy {
  readonly track: MediaStreamTrack
  /**
   * Another size or rate for this copy of the camera. Safari turns the camera itself up for it and
   * scales it down again for the other copies; it turns it down only where no other copy is in use.
   * Giving the copy back sets the camera back.
   */
  shape?(shape: CameraShape): Promise<void>
  /** How many others have a copy of the same device now. */
  others?(): number
  /** Opens the device afresh for everyone, unless that could put a question on the screen. */
  reopen?(): Promise<void>
  /** Stops this copy, and the device if it was the last one. May be called twice. */
  giveBack(): void
}

export interface CaptureOptions {
  /** Opens the camera or microphone with the settings in force now. Nothing else opens one to be shared. */
  open(kind: CaptureKind): Promise<LocalVideoTrack | LocalAudioTrack>
  /** Awaited before a device is opened. */
  opening?(): Promise<void>
  /** Whether opening this device again by itself is sure not to put a question on the screen. */
  mayReopen(kind: CaptureKind): Promise<boolean>
  /** Opens it for a moment, beside the one that gives nothing, to see whether it would open again. */
  opens?(kind: CaptureKind): Promise<boolean>
  /** The system gives nothing from a device that is on, and it may not be reopened by itself; or it was found to work. Turning it off changes neither. */
  silenced?(kind: CaptureKind, silent: boolean): void
  /** The camera was asked for another size or rate, and has answered or not: its picture looks different for a moment. */
  reshaped?(): void
  /** Everything is off, and has been for a moment: a device being replaced doesn't count. */
  allOff?(): void
}

export interface NurseryCapture {
  /**
   * A copy of the camera or microphone, opened if it isn't on. Everyone asking
   * at once shares one request. `gone` is called at most once, if the copy
   * stops and nobody here gave it back: the system ended the device, or
   * renew() did (`renewed`). It has then been given back.
   */
  borrow(kind: CaptureKind, gone: (renewed: boolean) => void): Promise<Copy>
  /**
   * Turns the device off for everyone, so the next borrow opens it afresh
   * (another camera, say). One still opening is thrown away and opened again.
   */
  renew(kind: CaptureKind): void
  /** Requests still opening are made once more when they fail, for everyone waiting: somebody is here to answer now. */
  askAgain(): void
  /** Everything off now, whoever has a copy, and every request still opening refused. Nobody is told. */
  closeAll(): void
  /** That device is on, and the system gives something from it. */
  gives(kind: CaptureKind): Promise<boolean>
  /** That device is on, or being opened; without a kind, either of them. */
  inUse(kind?: CaptureKind): boolean
}

/** How long the system may silence a device before it is opened afresh. Browsers do it briefly at the start. */
export const UNMUTE_LIMIT_MS = 2_000
/** How often a microphone in use is checked for giving nothing at all. */
export const CHECK_MS = 60_000
/** A device that is still silent after being opened afresh is left alone for longer each time. */
const FIRST_REPAIR_WAIT_MS = 5_000
const LONGEST_REPAIR_WAIT_MS = 10 * 60_000
const ALL_OFF_AFTER_MS = 500

interface Device {
  source: MediaStreamTrack
  /** It was found to give something. */
  works: () => void
  /** Stops listening to the device and the page. */
  forget: () => void
  /** Each copy, and what to do when the device stops. */
  copies: Map<MediaStreamTrack, (renewed: boolean) => void>
}

/** A camera that doesn't answer a change by then won't. Everything that watches over it would wait with it. */
export const RESHAPE_LIMIT_MS = 5_000
const reshape = async (track: MediaStreamTrack, { width, height, frameRate }: CameraShape): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    track.applyConstraints({ width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: frameRate, max: frameRate } }),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The camera did not answer')), RESHAPE_LIMIT_MS) })
  ]).finally(() => clearTimeout(timer))
}

/** Takes a device LiveKit opened out of its hands, still on: LiveKit would reopen it by itself. */
const takeOver = (opened: LocalVideoTrack | LocalAudioTrack): MediaStreamTrack => {
  const source = opened.mediaStreamTrack.clone()
  opened.stop()
  return source
}

export const createNurseryCapture = (options: CaptureOptions): NurseryCapture => {
  const devices = new Map<CaptureKind, Device>()
  const pending = new Map<CaptureKind, Promise<Device>>()
  const renewals: Record<CaptureKind, number> = { audio: 0, video: 0 }
  const repairs: Record<CaptureKind, { count: number; notBefore: number }> = {
    audio: { count: 0, notBefore: 0 }, video: { count: 0, notBefore: 0 }
  }
  /** Found silent, and not found to work since, off or on. */
  const doubted = new Set<CaptureKind>()
  // Aborted by closeAll(); each time everything closes, a new one starts.
  let session = new AbortController()

  const inUse = (kind?: CaptureKind): boolean =>
    kind ? devices.has(kind) || pending.has(kind) : devices.size > 0 || pending.size > 0

  let offTimer: ReturnType<typeof setTimeout> | undefined
  const maybeOff = (): void => {
    clearTimeout(offTimer)
    if (inUse()) return
    offTimer = setTimeout(() => { if (!inUse()) options.allOff?.() }, ALL_OFF_AFTER_MS)
  }

  const turnOff = (kind: CaptureKind, device: Device): void => {
    if (devices.get(kind) === device) devices.delete(kind)
    device.forget()
    device.source.stop()
    maybeOff()
  }

  const stopForEveryone = (kind: CaptureKind, device: Device, renewed = false): void => {
    const borrowers = [...device.copies]
    device.copies.clear()
    // Every copy first: Safari won't open a microphone again while one is live.
    for (const [copy] of borrowers) copy.stop()
    turnOff(kind, device)
    for (const [, gone] of borrowers) gone(renewed)
  }

  const adopt = (kind: CaptureKind, source: MediaStreamTrack): Device => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const inPlace = (): boolean => devices.get(kind) === device && document.visibilityState === 'visible'
    let said: boolean | null = null
    const say = (gives: boolean): void => {
      if (said === gives || (said === null && gives && !doubted.has(kind))) return
      said = gives
      if (gives) doubted.delete(kind)
      else doubted.add(kind)
      options.silenced?.(kind, !gives)
    }
    // Never where the browser could ask: at night nobody would answer, and the
    // question would take the other device, and what the system may yet give
    // back, with it. Then somebody has to be told instead.
    const repair = async (): Promise<void> => {
      if (!await options.mayReopen(kind).catch(() => false)) {
        if (devices.get(kind) === device) say(false)
        return
      }
      if (!inPlace()) return
      const { count, notBefore } = repairs[kind]
      if (Date.now() < notBefore) return
      repairs[kind] = { count: count + 1, notBefore: Date.now() + Math.min(LONGEST_REPAIR_WAIT_MS, FIRST_REPAIR_WAIT_MS * 2 ** count) }
      // Another app may still have it. Then the one that is on is all there is.
      if (options.opens && !await options.opens(kind)) {
        if (devices.get(kind) === device) say(false)
        return
      }
      if (inPlace()) stopForEveryone(kind, device)
    }
    // A call, or another app, can take a device away and leave it live but
    // silent for good. LiveKit repairs that only for a device it owns, and
    // mostly only on a phone (an iPad usually says it is a Mac).
    const check = async (): Promise<void> => {
      if (!inPlace()) return
      if (source.muted) return void await repair()
      if (kind === 'audio' && await isSilent(source)) {
        if (inPlace()) await repair()
        return
      }
      if (!inPlace() || source.muted) return
      say(true)
      repairs[kind] = { count: 0, notBefore: 0 }
    }
    const checkSoon = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => { void check() }, UNMUTE_LIMIT_MS)
    }
    const onEnded = (): void => stopForEveryone(kind, device)
    const often = setInterval(() => { void check() }, CHECK_MS)
    const device: Device = {
      source,
      copies: new Map(),
      works: () => say(true),
      forget: () => {
        clearTimeout(timer)
        clearInterval(often)
        source.removeEventListener('ended', onEnded)
        source.removeEventListener('mute', checkSoon)
        source.removeEventListener('unmute', checkSoon)
        document.removeEventListener('visibilitychange', checkSoon)
      }
    }
    source.addEventListener('ended', onEnded)
    source.addEventListener('mute', checkSoon)
    source.addEventListener('unmute', checkSoon)
    document.addEventListener('visibilitychange', checkSoon)
    devices.set(kind, device)
    if (doubted.has(kind)) checkSoon()
    return device
  }

  const live = (kind: CaptureKind): Device | undefined => {
    const device = devices.get(kind)
    if (device?.source.readyState !== 'ended') return device
    // Ended, but its event has not been delivered yet.
    stopForEveryone(kind, device)
    return devices.get(kind)
  }

  const openDevice = async (kind: CaptureKind, { signal }: AbortController): Promise<Device> => {
    for (;;) {
      const renewal = renewals[kind]
      const overtaken = (): boolean => renewals[kind] !== renewal
      try {
        await options.opening?.()
        signal.throwIfAborted()
        const source = takeOver(await options.open(kind))
        if (!signal.aborted && !overtaken()) return adopt(kind, source)
        source.stop()
        signal.throwIfAborted()
      } catch (cause) {
        // The other camera may open where this one failed.
        if (signal.aborted || !overtaken()) throw cause
      }
    }
  }

  /** The device, from the request already under way if there is one. */
  const acquire = (kind: CaptureKind): Promise<Device> => {
    const on = live(kind)
    if (on) return Promise.resolve(on)
    const waiting = pending.get(kind)
    if (waiting) return waiting
    clearTimeout(offTimer)
    const { signal } = session
    const opened = openDevice(kind, session)
    // Refused at once when everything closes: a prompt may stay unanswered.
    const request = new Promise<Device>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      opened.then(resolve, reject)
    }).finally(() => {
      if (pending.get(kind) === request) pending.delete(kind)
      maybeOff()
    })
    pending.set(kind, request)
    return request
  }

  return {
    borrow: async (kind, gone) => {
      const { signal } = session
      let from = await acquire(kind)
      // Closed, or renewed, in the moment between opening and here.
      while (devices.get(kind) !== from) {
        signal.throwIfAborted()
        from = await acquire(kind)
      }
      signal.throwIfAborted()
      const track = from.source.clone()
      let shaped = false
      const forget = (): void => track.removeEventListener('ended', onEnded)
      const reopen = async (): Promise<void> => {
        if (await options.mayReopen(kind) && devices.get(kind) === from) stopForEveryone(kind, from, true)
      }
      const setBack = (): void => {
        if (devices.get(kind) !== from) return
        void reshape(from.source, USUAL_SHAPE).catch(() => {
          // A call or another app has the camera, which answers nothing until it is given back.
          if (from.source.muted) from.source.addEventListener('unmute', setBack, { once: true })
          else return reopen()
        }).catch(() => undefined).finally(() => options.reshaped?.())
      }
      const giveBack = (): void => {
        forget()
        track.stop()
        if (!from.copies.delete(track)) return
        if (from.copies.size === 0) return turnOff(kind, from)
        // Whoever opens the next copy, LiveKit for one, gets the camera as it was opened.
        if (shaped) setBack()
      }
      // Only this copy: the device may still be fine for the others.
      const onEnded = (): void => {
        if (!from.copies.has(track)) return
        giveBack()
        gone(false)
      }
      track.addEventListener('ended', onEnded)
      from.copies.set(track, renewed => { forget(); gone(renewed) })
      const shape = async (wanted: CameraShape): Promise<void> => {
        if (!from.copies.has(track)) return
        shaped = true
        await reshape(track, wanted).finally(() => options.reshaped?.())
      }
      return { track, shape, others: () => from.copies.size - 1, reopen, giveBack }
    },
    renew: kind => {
      renewals[kind]++
      repairs[kind] = { count: 0, notBefore: 0 }
      const device = devices.get(kind)
      if (device) stopForEveryone(kind, device, true)
    },
    askAgain: () => { for (const kind of pending.keys()) renewals[kind]++ },
    closeAll: () => {
      const closing = session
      session = new AbortController()
      pending.clear()
      closing.abort(new Error('Monitoring is off'))
      for (const [kind, device] of [...devices]) {
        for (const copy of device.copies.keys()) copy.stop()
        device.copies.clear()
        turnOff(kind, device)
      }
      maybeOff()
    },
    gives: async kind => {
      const source = devices.get(kind)?.source
      if (!source || source.muted || (kind === 'audio' && await isSilent(source))) return false
      if (devices.get(kind)?.source !== source || source.muted) return false
      devices.get(kind)!.works()
      return true
    },
    inUse
  }
}

/**
 * A copy for LiveKit to publish. LiveKit stops its tracks in several places (a
 * closed room, an unpublish), and each of them gives the copy back.
 */
export const borrowForLiveKit = async (
  capture: NurseryCapture, kind: CaptureKind, gone: () => void
): Promise<LocalVideoTrack | LocalAudioTrack> => {
  const { LocalAudioTrack, LocalVideoTrack } = await import('livekit-client')
  const copy = await capture.borrow(kind, gone)
  // `true`: LiveKit may not reopen the device by itself.
  const track = kind === 'video'
    ? new LocalVideoTrack(copy.track, undefined, true)
    : new LocalAudioTrack(copy.track, undefined, true)
  const stop = track.stop.bind(track)
  track.stop = () => {
    stop()
    copy.giveBack()
  }
  return track
}

import type { LocalAudioTrack, LocalVideoTrack } from 'livekit-client'

// The one owner of the nursery's camera and microphone while they are sent to
// more than one place: LiveKit, and phones streaming directly on the home
// Wi-Fi. A device is opened once. Everyone who sends it gets a copy, and it is
// turned off when the last copy is given back.
//
// Copies, because whoever sends a track may also stop it: LiveKit stops the
// tracks it was given when its room closes, and a shared one would go silent
// for every direct phone, still connected, at that moment.

export type CaptureKind = 'audio' | 'video'

export interface Copy {
  readonly track: MediaStreamTrack
  /** Stops this copy, and the device if it was the last one. May be called twice. */
  giveBack(): void
}

export interface NurseryCapture {
  /**
   * A copy of the camera or microphone, which `open` opens if it isn't on.
   * `gone` is called at most once, if the device stops for everyone: the
   * system ended it, or renew() did. The copy has then been given back.
   */
  borrow(kind: CaptureKind, open: () => Promise<MediaStreamTrack>, gone: () => void): Promise<Copy>
  /** Turns the device off for everyone, so the next borrow opens it afresh (another camera, say). */
  renew(kind: CaptureKind): void
  /** That device is on; without a kind, either of them. */
  inUse(kind?: CaptureKind): boolean
}

/** After the page has been away, how long the system may take to give a silenced device back. */
export const UNMUTE_LIMIT_MS = 2_000

interface Device {
  source: MediaStreamTrack
  /** Stops listening to the device and the page. */
  forget: () => void
  /** Each copy, and who to tell when the device stops. */
  copies: Map<MediaStreamTrack, () => void>
}

/** `allOff` is called each time the last device has been turned off, whoever gave back the last copy. */
export const createNurseryCapture = (allOff: () => void = () => undefined): NurseryCapture => {
  const devices = new Map<CaptureKind, Device>()

  const turnOff = (kind: CaptureKind, device: Device): void => {
    if (devices.get(kind) === device) devices.delete(kind)
    device.forget()
    device.source.stop()
    if (devices.size === 0) allOff()
  }

  const stopForEveryone = (kind: CaptureKind, device: Device): void => {
    const borrowers = [...device.copies]
    device.copies.clear()
    // Every copy first: Safari won't open a microphone again while one is live.
    for (const [copy] of borrowers) copy.stop()
    turnOff(kind, device)
    for (const [, gone] of borrowers) gone()
  }

  const adopt = (kind: CaptureKind, source: MediaStreamTrack): Device => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onEnded = (): void => stopForEveryone(kind, device)
    // LiveKit does this for a device of its own: one the system silenced while
    // the page was away, and left silent, is opened again.
    const onVisibility = (): void => {
      clearTimeout(timer)
      if (document.visibilityState !== 'visible') return
      timer = setTimeout(() => { if (source.muted) stopForEveryone(kind, device) }, UNMUTE_LIMIT_MS)
    }
    const device: Device = {
      source,
      copies: new Map(),
      forget: () => {
        clearTimeout(timer)
        source.removeEventListener('ended', onEnded)
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
    source.addEventListener('ended', onEnded)
    document.addEventListener('visibilitychange', onVisibility)
    devices.set(kind, device)
    return device
  }

  const live = (kind: CaptureKind): Device | undefined => {
    const device = devices.get(kind)
    if (device?.source.readyState !== 'ended') return device
    // Ended, but its event has not been delivered yet.
    stopForEveryone(kind, device)
    return devices.get(kind)
  }

  return {
    borrow: async (kind, open, gone) => {
      let device = live(kind)
      if (!device) {
        const source = await open()
        device = live(kind)
        // Two requests overlapped (one took too long). One device is enough.
        if (device) source.stop()
        else device = adopt(kind, source)
      }
      const from = device
      const track = from.source.clone()
      from.copies.set(track, gone)
      return {
        track,
        giveBack: () => {
          track.stop()
          if (from.copies.delete(track) && from.copies.size === 0) turnOff(kind, from)
        }
      }
    },
    renew: kind => {
      const device = devices.get(kind)
      if (device) stopForEveryone(kind, device)
    },
    inUse: kind => kind ? devices.has(kind) : devices.size > 0
  }
}

/** Takes a device LiveKit opened out of its hands, still on: LiveKit would reopen it by itself. */
const takeOver = (opened: LocalVideoTrack | LocalAudioTrack): MediaStreamTrack => {
  const source = opened.mediaStreamTrack.clone()
  opened.stop()
  return source
}

/** Opens a device for someone other than LiveKit, with the same settings. */
export const borrowOpened = (
  capture: NurseryCapture, kind: CaptureKind, open: () => Promise<LocalVideoTrack | LocalAudioTrack>, gone: () => void
): Promise<Copy> => capture.borrow(kind, async () => takeOver(await open()), gone)

/**
 * A copy for LiveKit to publish. LiveKit stops its tracks in several places (a
 * closed room, an unpublish), and each of them gives the copy back.
 */
export const borrowForLiveKit = async <T extends LocalVideoTrack | LocalAudioTrack>(
  capture: NurseryCapture, kind: CaptureKind, open: () => Promise<T>, gone: () => void
): Promise<T> => {
  const { LocalAudioTrack, LocalVideoTrack } = await import('livekit-client')
  const copy = await borrowOpened(capture, kind, open, gone)
  // `true`: LiveKit may not reopen the device by itself.
  const track = kind === 'video'
    ? new LocalVideoTrack(copy.track, undefined, true)
    : new LocalAudioTrack(copy.track, undefined, true)
  const stop = track.stop.bind(track)
  track.stop = () => {
    stop()
    copy.giveBack()
  }
  return track as T
}

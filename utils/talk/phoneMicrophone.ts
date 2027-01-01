import { hasListenContext, resumeListenContext } from '../listenContext'
import { setPlaybackAudioSession } from '../listenBoost'
import { usesNativeMonitorAudio } from '../nativeMonitorAudio'

// The parent's microphone, on only while the button is held. Rooms on this phone
// play as 'playback' (listenBoost.ts), with which Safari opens no microphone.
// In the iPhone app they play natively, and WebKit chooses by itself.

export type MicrophoneTrouble = 'refused' | 'none' | 'failed'

const setSession = (type: 'play-and-record'): void => {
  const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession
  try {
    if (session) session.type = type
  } catch {
    // Then the browser decides, and may refuse the microphone.
  }
}

/** The latest press. An earlier one that still lets go of its microphone leaves the phone's sound as this one needs it. */
let latest: object | null = null

/** Call it from the press itself. `close` may come at any time, also before it is open. */
export const openPhoneMicrophone = (): { track: Promise<MediaStreamTrack>; close: () => void } => {
  const own = latest = {}
  let closed = false
  let opened: MediaStreamTrack | null = null
  const inApp = usesNativeMonitorAudio()
  if (!inApp) setSession('play-and-record')
  const giveBack = (): void => {
    // The other way round, the browser would end the microphone, or keep the phone's sound as in a call.
    opened?.stop()
    if (latest !== own || inApp) return
    setPlaybackAudioSession(hasListenContext())
    // Other rooms go on. If the phone took their sound for a moment, this is still the parent's touch.
    if (hasListenContext()) void resumeListenContext()
  }
  const track = (async () => {
    if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('No microphone here', 'NotFoundError')
    // With echo cancellation, unlike the iPad's: another room may be playing on this phone.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
    opened = stream.getAudioTracks()[0]!
    if (closed) {
      giveBack()
      throw new DOMException('No longer wanted', 'AbortError')
    }
    return opened
  })()
  track.catch(() => undefined)
  return {
    track,
    close: () => {
      if (closed) return
      closed = true
      giveBack()
    }
  }
}

export const microphoneTrouble = (cause: unknown): MicrophoneTrouble => {
  const name = String((cause as { name?: unknown } | null)?.name)
  return ['NotAllowedError', 'SecurityError'].includes(name) ? 'refused' : name === 'NotFoundError' ? 'none' : 'failed'
}

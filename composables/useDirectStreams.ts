import { readonly, ref } from 'vue'
import type { DeviceCredential } from '../types/monitor'
import { createIdentity } from '../utils/direct/grant'
import { createDirectNursery, type DirectNursery, type DirectNurseryOptions } from '../utils/direct/nursery'
import { openNurserySignal, type NurserySignal, type NurserySignalEvents } from '../utils/direct/signal'
import type { CaptureKind, Copy } from '../utils/nurseryCapture'
import type { CaptureReport } from '../utils/nurseryStatus'
import type { DirectSpeaker } from './useRoomSpeaker'
import { getDirectAccess, getDirectGrant } from '../utils/monitorApi'

/** Whether this browser can at all. */
export const canStreamDirectly = (): boolean => typeof RTCPeerConnection !== 'undefined' && 'generateCertificate' in RTCPeerConnection

/**
 * The nursery's streams to phones on the home Wi-Fi, beside LiveKit's.
 * useMonitorPublisher owns the camera and microphone and lends them out; this
 * only decides which phones get them. Independent of LiveKit's connection, so
 * they carry on while the internet is down.
 *
 * It also owns the iPad's one line to the connection service, which an iPad
 * that may leave LiveKit needs too, with or without direct streams.
 */
export const useDirectStreams = (options: {
  /** Monitoring is on and this page is still open. */
  wanted: () => boolean
  /** In the LiveKit room, where phones that can't be streamed to directly look for it. */
  inLiveKit: () => boolean
  openMedia: (kind: CaptureKind, gone: () => void) => Promise<Copy>
  mayAskAgain: (kind: CaptureKind) => Promise<boolean>
  control?: DirectNurseryOptions['control']
  /** What utils/connection/idleRest.ts and homeLine.ts need to know of the line. */
  line?: Pick<NurserySignalEvents, 'pass' | 'heard' | 'lost'> & Partial<Pick<NurserySignalEvents, 'welcome' | 'refused' | 'homeOnly'>>
  talk?: DirectSpeaker
  /** The line to the connection service is open, the first time or again. */
  lineOpened?: () => void
  /** Our server said whether parents may still talk, while it was asked who may watch. */
  mayTalk?: (on: boolean) => void
}) => {
  /** The phones being streamed to, by device ID. */
  const phones = ref<string[]>([])
  /** There are some, and each is sent both the camera and the microphone. */
  const complete = ref(false)
  /** At least one is connected and sent the microphone. */
  const sound = ref(false)
  interface Running { nurseryId: string; deviceId: string; direct: boolean; nursery: DirectNursery | null; signal: NurserySignal; sayReady: () => void }
  let running: Running | null = null
  /** A sharper picture is on for this family (utils/direct/sharperPicture.ts). */
  let sharper = false

  // Until an attempt fails, there is no reason to think it won't work.
  let microphoneWorks = true
  const captureWorks = (works: boolean): void => {
    if (microphoneWorks === works) return
    microphoneWorks = works
    running?.sayReady()
  }
  const openMedia = async (kind: CaptureKind, gone: () => void): Promise<Copy> => {
    try {
      const copy = await options.openMedia(kind, gone)
      if (kind === 'audio') captureWorks(true)
      return copy
    } catch (cause) {
      // Switched off meanwhile is not a failure.
      if (kind === 'audio' && options.wanted()) captureWorks(false)
      throw cause
    }
  }

  const stop = (): void => {
    const stopping = running
    running = null
    stopping?.nursery?.close()
    stopping?.signal.close()
    phones.value = []
    complete.value = false
    sound.value = false
  }

  /** The line alone, for an iPad that isn't streamed from directly. */
  const startLine = (credential: DeviceCredential, nurseryId: string): void => {
    const signal = openNurserySignal(credential, request => request(), {
      ...options.line, allowed: () => undefined, welcome: () => options.lineOpened?.(), refused: () => undefined, inLiveKit: options.inLiveKit
    })
    running = { nurseryId, deviceId: credential.deviceId, direct: false, nursery: null, signal, sayReady: () => undefined }
  }

  /** On for this nursery, as our server just said. Does nothing if it already is. */
  const start = (credential: DeviceCredential, nurseryId: string, { direct: wanted = true, idle = false, sharper: sharp = false } = {}): void => {
    sharper = sharp
    // Without WebRTC certificates (or the connection service), LiveKit alone.
    const direct = wanted && canStreamDirectly()
    if (running?.nurseryId === nurseryId && running.deviceId === credential.deviceId && running.direct === direct) return
    stop()
    if (!direct) {
      if (idle) startLine(credential, nurseryId)
      return
    }
    let nursery: DirectNursery | null = null
    let said: boolean | null = null
    // A phone may still ask when told no: this is only a hint, so nothing waits for it.
    const sayReady = (again = false): void => {
      void identity.get().then(() => microphoneWorks, () => false).then(ready => {
        if (running?.nursery !== nursery || (ready === said && !again)) return
        if (signal?.send({ type: 'direct', ready })) said = ready
      })
    }
    const identity = createIdentity(fingerprint => getDirectGrant(credential, fingerprint))
    const signal = openNurserySignal(credential, identity.with, {
      ...options.line,
      allowed: (devices, talk) => {
        if (talk !== undefined) options.mayTalk?.(talk)
        if (devices) nursery?.allow(devices)
        else nursery?.recheck()
      },
      welcome: () => {
        sayReady(true)
        options.line?.welcome?.()
        options.lineOpened?.()
      },
      refused: () => {
        nursery?.recheck()
        options.line?.refused?.()
      },
      inLiveKit: options.inLiveKit
    })
    if (!signal) return
    const own: DirectNursery = createDirectNursery({
      nurseryId,
      signal,
      identity: identity.get,
      wanted: () => options.wanted() && running?.nursery === own,
      openMedia,
      mayAskAgain: options.mayAskAgain,
      talk: options.talk,
      control: options.control,
      sharper: () => sharper,
      allowed: async () => {
        const { devices, talk } = await getDirectAccess(credential)
        options.mayTalk?.(talk === true)
        return devices
      },
      onPhones: (devices, both, hearing) => {
        if (running?.nursery !== own) return
        phones.value = devices
        complete.value = both
        sound.value = hearing
      }
    })
    nursery = own
    running = { nurseryId, deviceId: credential.deviceId, direct: true, nursery: own, signal, sayReady }
    // Its grant is then here before the first phone asks.
    sayReady()
  }

  return {
    phones: readonly(phones),
    complete: readonly(complete),
    sound: readonly(sound),
    /** Why the picture or sound is missing. */
    tell: (report: CaptureReport): void => { running?.nursery?.tell(report) },
    /** The microphone waits for a tap on Allow here, or no longer. */
    asking: (now: boolean): void => { running?.nursery?.asking(now) },
    start,
    stop,
    /** Sent to every phone in the microphone's place while a parent talks here; null: the microphone again. */
    muffle: async (instead: MediaStreamTrack | null): Promise<void> => { await running?.nursery?.muffle(instead) },
    /** What sends the microphone to a phone, if one is sent it. */
    microphone: (): MediaStreamTrack | null => running?.nursery?.microphone() ?? null,
    /** `talk.state()` is another one. */
    sayTalk: (): void => { running?.nursery?.sayTalk() },
    /** The microphone opened, or didn't, for whoever asked. Without the camera a phone still gets the sound. */
    captureWorks,
    /** A device opened, for whoever asked. */
    opened: (kind: CaptureKind): void => { running?.nursery?.opened(kind) },
    /** LiveKit closed the room or is reconnecting, which is how a removed phone looks from here. */
    recheck: (): void => { running?.nursery?.recheck() },
    /** LiveKit works, so the internet does: don't sit out a long wait for the connection service. */
    online: (): void => { running?.signal.check?.() },
    lineOpen: (): boolean => running?.signal.open?.() ?? false,
    say: (message: Parameters<NurserySignal['say']>[0]): boolean => running?.signal.say(message) ?? false,
    /** This iPad is in LiveKit now, where a phone may have called it. */
    arrived: (): void => { running?.signal.arrived?.() }
  }
}

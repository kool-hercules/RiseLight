import { readonly, ref } from 'vue'
import type { DeviceCredential } from '../types/monitor'
import { createIdentity } from '../utils/direct/grant'
import { createDirectNursery, type DirectNursery } from '../utils/direct/nursery'
import { openNurserySignal, type OpenSignal } from '../utils/direct/signal'
import type { NurseryMessage, PhoneMessage } from '../utils/direct/messages'
import type { CaptureKind, Copy } from '../utils/nurseryCapture'
import type { CaptureReport } from '../utils/nurseryStatus'
import { getDirectAccess, getDirectGrant } from '../utils/monitorApi'

/**
 * The nursery's streams to phones on the home Wi-Fi, beside LiveKit's.
 * useMonitorPublisher owns the camera and microphone and lends them out; this
 * only decides which phones get them. Independent of LiveKit's connection, so
 * they carry on while the internet is down.
 */
export const useDirectStreams = (options: {
  /** Monitoring is on and this page is still open. */
  wanted: () => boolean
  /** In the LiveKit room, where phones that can't be streamed to directly look for it. */
  inLiveKit: () => boolean
  openMedia: (kind: CaptureKind, gone: () => void) => Promise<Copy>
  mayAskAgain: (kind: CaptureKind) => Promise<boolean>
}) => {
  /** The phones being streamed to, by device ID. */
  const phones = ref<string[]>([])
  /** There are some, and each is sent both the camera and the microphone. */
  const complete = ref(false)
  /** At least one is connected and sent the microphone. */
  const sound = ref(false)
  let running: { nurseryId: string; deviceId: string; nursery: DirectNursery; signal: OpenSignal<NurseryMessage, PhoneMessage>; sayReady: () => void } | null = null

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
    stopping?.nursery.close()
    stopping?.signal.close()
    phones.value = []
    complete.value = false
    sound.value = false
  }

  /** On for this nursery, as our server just said. Does nothing if it already is. */
  const start = (credential: DeviceCredential, nurseryId: string): void => {
    if (running?.nurseryId === nurseryId && running.deviceId === credential.deviceId) return
    stop()
    // Without WebRTC certificates (or the connection service), LiveKit alone.
    if (typeof RTCPeerConnection === 'undefined' || !('generateCertificate' in RTCPeerConnection)) return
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
      allowed: devices => devices ? nursery?.allow(devices) : nursery?.recheck(),
      welcome: () => sayReady(true),
      refused: () => nursery?.recheck(),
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
      allowed: async () => (await getDirectAccess(credential)).devices,
      onPhones: (devices, both, hearing) => {
        if (running?.nursery !== own) return
        phones.value = devices
        complete.value = both
        sound.value = hearing
      }
    })
    nursery = own
    running = { nurseryId, deviceId: credential.deviceId, nursery: own, signal, sayReady }
    // Its grant is then here before the first phone asks.
    sayReady()
  }

  return {
    phones: readonly(phones),
    complete: readonly(complete),
    sound: readonly(sound),
    /** Why the picture or sound is missing. */
    tell: (report: CaptureReport): void => { running?.nursery.tell(report) },
    /** The microphone waits for a tap on Allow here, or no longer. */
    asking: (now: boolean): void => { running?.nursery.asking(now) },
    start,
    stop,
    /** The microphone opened, or didn't, for whoever asked. Without the camera a phone still gets the sound. */
    captureWorks,
    /** A device opened, for whoever asked. */
    opened: (kind: CaptureKind): void => { running?.nursery.opened(kind) },
    /** LiveKit closed the room or is reconnecting, which is how a removed phone looks from here. */
    recheck: (): void => { running?.nursery.recheck() },
    /** LiveKit works, so the internet does: don't sit out a long wait for the connection service. */
    online: (): void => { running?.signal.check?.() }
  }
}

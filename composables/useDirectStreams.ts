import { readonly, ref } from 'vue'
import type { DeviceCredential } from '../types/monitor'
import { createIdentity } from '../utils/direct/grant'
import { createDirectNursery, type DirectMedia, type DirectNursery } from '../utils/direct/nursery'
import { openNurserySignal, type OpenSignal } from '../utils/direct/signal'
import type { NurseryMessage, PhoneMessage } from '../utils/direct/messages'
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
  openMedia: (gone: () => void) => Promise<DirectMedia>
}) => {
  /** The phones being streamed to, by device ID. */
  const phones = ref<string[]>([])
  let running: { nurseryId: string; deviceId: string; nursery: DirectNursery; signal: OpenSignal<NurseryMessage, PhoneMessage>; sayReady: () => void } | null = null

  // Until an attempt fails, there is no reason to think it won't work.
  let cameraWorks = true
  const captureWorks = (works: boolean): void => {
    if (cameraWorks === works) return
    cameraWorks = works
    running?.sayReady()
  }
  const openMedia = async (gone: () => void): Promise<DirectMedia> => {
    try {
      const media = await options.openMedia(gone)
      captureWorks(true)
      return media
    } catch (cause) {
      // Switched off meanwhile is not a failure.
      if (options.wanted()) captureWorks(false)
      throw cause
    }
  }

  const stop = (): void => {
    const stopping = running
    running = null
    stopping?.nursery.close()
    stopping?.signal.close()
    phones.value = []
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
      void identity.get().then(() => cameraWorks, () => false).then(ready => {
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
      allowed: async () => (await getDirectAccess(credential)).devices,
      onPhones: devices => { if (running?.nursery === own) phones.value = devices }
    })
    nursery = own
    running = { nurseryId, deviceId: credential.deviceId, nursery: own, signal, sayReady }
    // Its grant is then here before the first phone asks.
    sayReady()
  }

  return {
    phones: readonly(phones),
    start,
    stop,
    /** The camera and microphone opened, or didn't, for whoever asked. */
    captureWorks,
    /** LiveKit closed the room or is reconnecting, which is how a removed phone looks from here. */
    recheck: (): void => { running?.nursery.recheck() },
    /** LiveKit works, so the internet does: don't sit out a long wait for the connection service. */
    online: (): void => { running?.signal.check?.() }
  }
}

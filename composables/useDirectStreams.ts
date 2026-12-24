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
  openMedia: (gone: () => void) => Promise<DirectMedia>
}) => {
  /** The phones being streamed to, by device ID. */
  const phones = ref<string[]>([])
  let running: { nurseryId: string; deviceId: string; nursery: DirectNursery; signal: OpenSignal<NurseryMessage, PhoneMessage> } | null = null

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
    const signal = openNurserySignal(credential, nurseryId, () => { void running?.nursery.recheck() })
    if (!signal) return
    const identity = createIdentity(fingerprint => getDirectGrant(credential, fingerprint))
    const nursery = createDirectNursery({
      nurseryId,
      signal,
      identity: identity.get,
      wanted: () => options.wanted() && running?.nursery === nursery,
      openMedia: options.openMedia,
      stillAllowed: async devices => (await getDirectAccess(credential, devices)).allowed,
      onPhones: devices => { if (running?.nursery === nursery) phones.value = devices }
    })
    running = { nurseryId, deviceId: credential.deviceId, nursery, signal }
    // Ready before the first phone asks.
    void identity.get().catch(() => undefined)
  }

  return {
    phones: readonly(phones),
    start,
    stop,
    /** LiveKit closed the room or is reconnecting, which is how a removed phone looks from here. */
    recheck: (): void => { void running?.nursery.recheck() }
  }
}

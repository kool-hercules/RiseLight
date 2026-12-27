import { useDirectStreams } from '../../composables/useDirectStreams'

// The iPad's real side of direct streaming, put into nursery.html by direct.mjs.
// The page only lends it the made-up microphone and picture.
export const startDirect = (deviceId: string, nurseryId: string, tracks: Partial<Record<'audio' | 'video', MediaStreamTrack>>) => {
  const streams = useDirectStreams({
    wanted: () => true,
    inLiveKit: () => true,
    mayAskAgain: async () => true,
    openMedia: async kind => {
      const track = tracks[kind]?.clone()
      if (!track) throw new Error(`No ${kind}`)
      return { track, giveBack: () => track.stop() }
    }
  })
  streams.start({ deviceId, secret: 'secret', role: 'monitor', monitorId: nurseryId, householdId: 'household', displayName: 'Nursery' }, nurseryId)
  return { phones: () => [...streams.phones.value], stop: streams.stop }
}

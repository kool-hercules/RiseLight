// What someone with a modified app could do: keep every token they were ever
// given, and go straight to the media server with it.
import { Room, RoomEvent } from 'livekit-client'

const seen: string[] = []
let room: Room | null = null

Object.assign(window, {
  tampered: {
    /** Joins with a raw token; says who is there, or why it was refused. */
    async join(url: string, token: string) {
      room = new Room()
      room.on(RoomEvent.TrackSubscribed, track => seen.push(track.kind))
      try {
        await room.connect(url, token)
      } catch (error) {
        return { joined: false, error: String(error) }
      }
      await new Promise(resolve => setTimeout(resolve, 3000))
      return { joined: true, others: room.remoteParticipants.size }
    },
    state: () => ({ state: room?.state, others: room?.remoteParticipants.size ?? 0, tracks: seen.length }),
    /** The token LiveKit renewed for this connection. */
    renewed: () => (room as unknown as { engine?: { token?: string } } | null)?.engine?.token
  }
})

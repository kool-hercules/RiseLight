import { Room, VideoPresets, createLocalVideoTrack } from 'livekit-client'
import { createLiveKitSource, type RoomSource } from '../utils/roomSource'

// The two pages of lab/windowSize.mjs.

const own = window as unknown as Record<string, unknown>
const sumOf = async (peer: RTCPeerConnection | undefined, type: string, key: string): Promise<number> =>
  [...((await peer?.getStats()) ?? new Map()).values()].filter(stat => stat.type === type && stat.kind === 'video').reduce((sum, stat) => sum + (stat[key] ?? 0), 0)

const peers: RTCPeerConnection[] = []
const Native = window.RTCPeerConnection
window.RTCPeerConnection = class extends Native {
  constructor (...args: ConstructorParameters<typeof Native>) { super(...args); peers.push(this) }
}

/** As useMonitorPublisher.ts publishes it. */
own.startNursery = async (url: string, token: string, simulcast: boolean) => {
  const room = new Room({ adaptiveStream: true, dynacast: true })
  await room.connect(url, token)
  await room.localParticipant.publishTrack(await createLocalVideoTrack({ resolution: { ...VideoPresets.h720.resolution, frameRate: 15 } }), { simulcast })
}
own.sentBytes = async () => (await Promise.all(peers.map(peer => sumOf(peer, 'outbound-rtp', 'bytesSent')))).reduce((sum, bytes) => sum + bytes, 0)

let source: RoomSource
let small = false
const video = document.createElement('video')
const seen = { last: 0, longest: 0 }
own.startPhone = async (url: string, token: string) => {
  Object.assign(video, { muted: true, playsInline: true })
  Object.assign(video.style, { width: '640px', height: '360px' })
  document.body.append(video)
  const look = (now: number): void => {
    if (seen.last) seen.longest = Math.max(seen.longest, now - seen.last)
    seen.last = now
    video.requestVideoFrameCallback(look)
  }
  video.requestVideoFrameCallback(look)
  const none = (): void => undefined
  source = createLiveKitSource({ wsUrl: url, token, pictureOnly: true, pictureWanted: () => true, pictureSmall: () => small, pixelDensity: 2 }, {
    track: track => { track.attach(video) }, trackGone: none, reconnecting: none, reconnected: none, lost: none, nurserySays: none, someoneLeft: none, renamed: none
  })
  await source.join()
}
own.setSmall = (now: boolean) => { small = now; source.setPictureWanted(true) }
own.look = async () => {
  const longest = seen.longest
  seen.longest = 0
  return { bytes: await source.pictureBytes!(), size: `${video.videoWidth}x${video.videoHeight}`, longest: Math.round(longest), frames: video.getVideoPlaybackQuality().totalVideoFrames, at: performance.now() }
}

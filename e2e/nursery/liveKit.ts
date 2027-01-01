// Stands in for livekit-client in e2e/nursery.spec.ts: a room that is always
// there, and a camera and microphone that open at once, unless the page's own browser
// asks first (see open.ts). It is told, because WebKit counts from there.

type Listener = (...args: unknown[]) => void
class Emitter {
  private listeners = new Map<string, Listener[]>()
  on(event: string, listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
    return this
  }
  emit(event: string, ...args: unknown[]): void { for (const listener of this.listeners.get(event) ?? []) listener(...args) }
}
const browser = (window as unknown as { browser: { opened(): Promise<void>; closed(): void } }).browser

export class Room extends Emitter {
  state = 'disconnected'
  remoteParticipants = new Map<string, object>()
  engine = {}
  localParticipant = {
    trackPublications: new Map<object, { track: object }>(),
    publishTrack: async (track: object) => { this.localParticipant.trackPublications.set(track, { track }) },
    unpublishTrack: async (track: object) => { this.localParticipant.trackPublications.delete(track) },
    publishData: async () => undefined,
    setAttributes: async (attributes: { capture?: string }) => { Object.assign(window, { reported: attributes.capture }) }
  }
  async connect(): Promise<void> {
    this.state = 'connected'
    Object.assign(window, { room: this })
  }
  disconnect(): void { this.state = 'disconnected' }
}
export const RoomEvent = {
  ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Reconnecting: 'reconnecting', Reconnected: 'reconnected',
  Disconnected: 'disconnected', RoomMetadataChanged: 'metadata', LocalTrackUnpublished: 'unpublished', ConnectionStateChanged: 'state', DataReceived: 'data'
}
export const DisconnectReason = { CLIENT_INITIATED: 1 }
export const Track = { Source: { Camera: 'camera', Microphone: 'microphone' } }
export const TrackEvent = { Ended: 'ended', Restarted: 'restarted' }
export const VideoPresets = { h720: { resolution: {} } }

const open = async () => {
  await browser.opened()
  let live = true
  return Object.assign(new Emitter(), {
    mediaStreamTrack: { muted: false, readyState: 'live' },
    attach: () => undefined,
    detach: () => undefined,
    getSenderStats: async () => undefined,
    stop: () => { if (live) browser.closed(); live = false }
  })
}
export const createLocalVideoTrack = open
export const createLocalAudioTrack = open

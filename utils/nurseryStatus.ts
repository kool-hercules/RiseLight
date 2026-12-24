import type { FamilyDevice, MonitorConnectionState, Nursery } from '../types/monitor'

/**
 * Whether the camera and microphone will open by themselves: 'ready' they
 * will, 'ask' someone may have to tap Allow first, 'blocked' they were refused.
 */
export type CapturePermission = 'ready' | 'ask' | 'blocked'
/** What a waiting phone is told: also 'failed', for one that is busy, broken or being retried. */
export type CaptureReport = CapturePermission | 'failed'

// The nursery tells a waiting phone why there is no picture, as a data message
// in the live room. Phones from before this ignore it.
export const CAPTURE_TOPIC = 'riselight-capture'
export const encodeCapture = (capture: CaptureReport): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(JSON.stringify({ capture })))
export const decodeCapture = (payload: Uint8Array): CaptureReport | null => {
  try {
    const { capture } = JSON.parse(new TextDecoder().decode(payload)) as { capture?: unknown }
    return capture === 'ready' || capture === 'ask' || capture === 'blocked' || capture === 'failed' ? capture : null
  } catch {
    return null
  }
}

/** Phones that can watch the nursery with this name. Some people may only see some rooms. */
export const phonesWatching = (devices: readonly FamilyDevice[], name: string | null): number =>
  devices.filter(device => device.role !== 'monitor' && !device.revokedAt &&
    (!device.nurseryNames || name === null || device.nurseryNames.includes(name))).length

export interface NurseryStatusInput {
  /** It has a nursery identity stored. */
  setUp: boolean
  connection: MonitorConnectionState
  viewerCount: number
  /** Camera and microphone are both being sent. */
  publishing: boolean
  capture: CapturePermission
  /** The camera or microphone would not open or stopped, for another reason. */
  failed?: boolean
  /** Phones that can watch it; null until known. */
  phones: number | null
  /** What went wrong, from the publisher. */
  error: string | null
}

export interface NurseryStatus {
  tone: 'ready' | 'live' | 'attention'
  title: string
  detail: string
}

const attention = (title: string, detail: string): NurseryStatus => ({ tone: 'attention', title, detail })

/**
 * What a nursery device says about itself, on its light and in settings.
 * "Ready" is a promise that the camera will start when a parent opens the live
 * view, so anything that would break it comes first.
 */
export const nurseryStatus = (input: NurseryStatusInput): NurseryStatus => {
  if (!input.setUp) return attention('Not set up', 'Nobody can watch. Tap, then open Settings > Nurseries.')
  if (input.connection === 'offline') return attention('No internet', 'Nobody can watch until it is back.')
  if (input.failed && input.viewerCount > 0 && input.capture !== 'blocked') {
    return attention('Camera or microphone failed', 'A parent has no picture or sound. Turn Monitor off and on in Settings > Nurseries.')
  }
  if (input.connection === 'error' && input.capture !== 'blocked') return attention('Not working', input.error ?? 'Nobody can watch. Open Settings > Nurseries.')
  if (input.publishing && input.viewerCount > 0) {
    return { tone: 'live', title: 'Streaming', detail: `Camera and microphone on · ${input.viewerCount} watching` }
  }
  if (input.capture === 'blocked') return attention('Camera or microphone blocked', 'Tap, then tap Allow camera and microphone.')
  if (input.connection !== 'connected') return attention('Connecting…', 'Nobody can watch yet.')
  if (input.phones === 0) return attention('No phone linked', 'Nobody can watch. Tap, then open Settings > People & invites.')
  if (input.capture === 'ask') return attention('Camera not allowed yet', 'Tap, then tap Allow camera and microphone.')
  if (input.viewerCount > 0) return attention('Starting camera…', 'A parent is waiting for the picture.')
  return { tone: 'ready', title: 'Ready', detail: 'Camera and microphone are off. They start when a parent opens the live view.' }
}

/** "5 min ago", for a device that is off. */
export const timeAgo = (iso: string, now = Date.now()): string => {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000)
  if (!Number.isFinite(minutes)) return 'a while ago'
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} hr ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}

/** Whether a nursery's device is on, as a phone shows it. Unknown never reads as on or off. */
export const presenceLabel = (nursery: Pick<Nursery, 'online' | 'lastSeenAt'>, now = Date.now()): string => {
  if (nursery.online) return 'On'
  if (nursery.online === null) return 'Can’t check right now'
  return nursery.lastSeenAt ? `Off · last seen ${timeAgo(nursery.lastSeenAt, now)}` : 'Off'
}

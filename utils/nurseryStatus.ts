import type { FamilyDevice, MonitorConnectionState, Nursery } from '../types/monitor'

/**
 * Whether the camera and microphone will open by themselves: 'ready' they
 * will, 'unsure' they did before but the browser may ask again, 'ask' someone
 * has to tap Allow first, 'blocked' they were refused.
 */
export type CapturePermission = 'ready' | 'unsure' | 'ask' | 'blocked'
/**
 * What is known while the answer is 'unsure' (lookAtCheck() in
 * capturePermission.ts). Stays on this device: phones are told 'unsure', which
 * pages of every age understand.
 */
export interface CaptureCheck {
  /** 'asks': the browser says itself that it wouldn't just open them. 'checking':
   * it says it would, which counts only later. 'unknown': it can't say. */
  state: 'asks' | 'checking' | 'unknown'
  who: 'Safari' | 'The iPad' | 'This browser'
  /** Which of them it would ask for. */
  wouldAsk: ('camera' | 'microphone')[]
  /** Milliseconds until the check is over; null before it runs. */
  left: number | null
}
/** What a waiting phone is told: also 'failed', for one that is busy, broken or being retried. 'camera' and
 * 'camera-blocked': only the camera failed, or was refused, and the sound goes on. */
export type CaptureReport = CapturePermission | 'failed' | 'camera' | 'camera-blocked'
const REPORTS: readonly unknown[] = ['ready', 'unsure', 'ask', 'blocked', 'failed', 'camera', 'camera-blocked'] satisfies CaptureReport[]
export const captureReport = (value: unknown): CaptureReport | null => REPORTS.includes(value) ? value as CaptureReport : null

/** What a nursery device says of itself to the server, in its LiveKit attributes. */
export const CAPTURE_ATTRIBUTE = 'capture'

// The nursery tells a waiting phone why there is no picture, as a data message
// in the live room. Phones from before this ignore it.
export const CAPTURE_TOPIC = 'riselight-capture'
export const encodeCapture = (capture: CaptureReport): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(JSON.stringify({ capture })))
export const decodeCapture = (payload: Uint8Array): CaptureReport | null => {
  try {
    return captureReport((JSON.parse(new TextDecoder().decode(payload)) as { capture?: unknown }).capture)
  } catch {
    return null
  }
}

/** Phones that can watch the nursery with this name. Some people may only see some rooms. */
export const watchingPhones = (devices: readonly FamilyDevice[], name: string | null): FamilyDevice[] =>
  devices.filter(device => device.role !== 'monitor' && !device.revokedAt &&
    (!device.nurseryNames || name === null || device.nurseryNames.includes(name)))
/** Every phone in the family, whichever rooms it may watch. */
export const linkedPhones = (devices: readonly FamilyDevice[]): FamilyDevice[] =>
  devices.filter(device => device.role !== 'monitor' && !device.revokedAt)
export const phonesWatching = (devices: readonly FamilyDevice[], name: string | null): number => watchingPhones(devices, name).length

export interface NurseryStatusInput {
  /** It has a nursery identity stored, and nobody is still deciding which nursery it is. */
  setUp: boolean
  connection: MonitorConnectionState
  viewerCount: number
  /** Camera and microphone are both being sent. */
  publishing: boolean
  capture: CapturePermission
  /** More about 'unsure'. */
  check?: CaptureCheck | null
  /** The browser has been asked for them and is waiting for somebody to answer. */
  asking?: boolean
  /** They would not open the last time, or stopped, for another reason than permission. */
  failed?: boolean
  /** That was only the camera: the microphone goes on. */
  cameraOnly?: boolean
  /** Only the camera was refused: the microphone goes on. */
  cameraRefused?: boolean
  /** Phones are watching over the home Wi-Fi, which needs no internet. */
  direct?: boolean
  /** At least one of them is connected and sent the microphone. */
  directSound?: boolean
  /** Phones that can watch it; null until known. */
  phones: number | null
  /** What went wrong, from the publisher. */
  error: string | null
  /** What is on to tell phones of sound or movement here (noticeSign()); null for nothing. */
  notice?: string | null
  /** That only says that it was turned off here. */
  noticeOff?: boolean
  /** What of that gives nothing (noticeTrouble()). */
  noticeTrouble?: 'failed' | 'both' | 'camera' | 'ask' | null
}

export interface NurseryStatus {
  /** 'unsure': nothing is known to be wrong, but it can't promise either. */
  tone: 'ready' | 'live' | 'unsure' | 'attention'
  title: string
  detail: string
  /** Also on, or meant to be, to tell phones of sound or movement here. */
  notice?: string
}

const attention = (title: string, detail: string): NurseryStatus => ({ tone: 'attention', title, detail })

const inSentence = (who: CaptureCheck['who']): string => who === 'Safari' ? who : who.charAt(0).toLowerCase() + who.slice(1)

/** What is left of the check that only takes time. */
const timeLeft = ({ left }: CaptureCheck): string =>
  left === null ? 'It takes about 11 min once the camera is off.' : `About ${Math.max(1, Math.ceil(left / 60_000))} min left.`

// Never that a parent can watch: after a minute without the camera, WebKit asks
// again unless the website is on Allow, long before it says so (willAsk()).
const unsureStatus = (check: CaptureCheck | null | undefined): NurseryStatus => {
  if (check?.state === 'checking') {
    return { tone: 'unsure', title: 'Checking the camera permission', detail: `${timeLeft(check)} Until it says Ready, somebody here may have to tap Allow.` }
  }
  return check?.state === 'asks'
    ? { tone: 'unsure', title: `${check.who} may ask again`, detail: 'Before a parent can watch, somebody here may have to tap Allow. Tap to see why.' }
    : { tone: 'unsure', title: 'The camera may need a tap', detail: 'This device can’t tell if it will start by itself. Somebody here may first have to tap Allow.' }
}

const streamStatus = (input: NurseryStatusInput): NurseryStatus => {
  const { viewerCount } = input
  // Asleep, it comes when called, which is all that being connected promises.
  const connection = input.connection === 'asleep' ? 'connected' : input.connection
  if (!input.setUp) return attention('Not set up', 'Nobody can watch. Tap, then tap Set up baby monitor.')
  if (connection === 'offline' && !input.direct) return attention('No internet', 'Nobody can watch until it is back.')
  if (input.asking) return attention('Tap Allow', 'The camera or microphone is waiting for an answer on this screen.')
  const soundOnly = viewerCount > 0 && (connection === 'connected' || input.directSound) ? 'Parents have sound, but no picture. ' : ''
  if (input.capture === 'blocked' && input.cameraRefused) return attention('Camera blocked', `${soundOnly}Tap, then tap Allow camera and microphone.`)
  if (input.capture === 'blocked') return attention('Camera or microphone blocked', 'Tap, then tap Allow camera and microphone.')
  if (input.failed && input.cameraOnly) {
    return attention('Camera failed', `${soundOnly}Tap, then tap Try camera and microphone.`)
  }
  if (input.failed) {
    return attention('Camera or microphone failed', `${viewerCount > 0 ? 'A parent may have no picture or sound. ' : ''}Tap, then tap Try camera and microphone.`)
  }
  if (!input.direct) {
    if (connection === 'error') return attention('Not working', input.error ?? 'Nobody can watch. Open Settings > Baby monitor.')
    if (connection === 'reconnecting') return attention('Reconnecting…', 'Nobody can watch until it is back.')
    if (connection !== 'connected') return attention('Connecting…', 'Nobody can watch yet.')
  }
  if (input.publishing && viewerCount > 0) {
    return { tone: 'live', title: 'Streaming', detail: `${connection === 'connected' ? 'Camera and microphone on' : 'On the home Wi-Fi only'} · ${viewerCount} watching` }
  }
  if (input.phones === 0) return attention('No phone linked', 'Nobody can watch. Tap, then open Settings > People & invites.')
  if (input.capture === 'ask') return attention('Camera not allowed yet', 'Tap, then tap Allow camera and microphone.')
  if (viewerCount > 0) return attention('Starting camera…', 'A parent is waiting for the picture.')
  if (input.capture === 'unsure') return unsureStatus(input.check)
  if (input.phones === null) return { tone: 'unsure', title: 'Checking…', detail: 'Not sure yet that a phone is linked.' }
  return { tone: 'ready', title: 'Ready', detail: 'Camera and microphone are off. They start when a parent opens the live view.' }
}

/**
 * What a nursery device says about itself, on its light and in settings.
 * "Ready" is a promise that the camera will start when a parent opens the live
 * view, so anything that would break it, or that isn't known, comes first.
 */
export const nurseryStatus = (input: NurseryStatusInput): NurseryStatus => {
  const status = streamStatus(input)
  if (!input.notice || status.tone === 'live') return status
  // Never Ready for a room that can't be heard or seen: phones are told the same.
  if (status.tone === 'ready' && input.noticeTrouble) {
    return attention({ failed: 'Can’t hear the room', both: 'Can’t hear or see the room', camera: 'Can’t see the room', ask: 'Camera or microphone not allowed yet' }[input.noticeTrouble], input.notice)
  }
  // "Camera and microphone are off" would not be true.
  return status.tone === 'ready' && !input.noticeOff ? { ...status, detail: input.notice } : { ...status, notice: input.notice }
}

/** Beside the button that asks for the camera and microphone. */
export const captureNotice = (failed: boolean): string =>
  failed ? 'The camera or microphone did not work the last time. Another app may be using it.'
    : 'Somebody here has to allow the camera and microphone before a parent can watch.'

/** The same while it is unsure: what is known, and what that means. Never that something is wrong. */
export const checkNotice = (check: CaptureCheck): { lead: string; detail: string } => {
  if (check.state === 'asks') {
    return {
      lead: `${check.who} may ask for the camera again.`,
      detail: 'A parent may then see nothing until somebody here taps Allow. Waiting doesn’t change that.'
    }
  }
  if (check.state === 'checking') {
    return {
      lead: `Checking the camera permission. ${timeLeft(check)}`,
      detail: `Until it says Ready, ${inSentence(check.who)} may ask for the camera when a parent starts watching, and somebody here has to tap Allow. Leave RiseLight open on this screen. Watching, leaving or reloading this page, or turning Monitor off and on starts the check again. That does no harm.`
    }
  }
  return { lead: 'This device can’t tell if the camera will start by itself.', detail: 'Somebody here may first have to tap Allow.' }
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

const ON_BUT: Record<Exclude<CaptureReport, 'ready'>, string> = {
  // Also from older pages, and from an iPad where waiting changes nothing.
  unsure: 'On · may ask for the camera first',
  ask: 'On · needs camera permission',
  blocked: 'On · needs camera permission',
  failed: 'On · camera or microphone failed',
  camera: 'On · sound only, camera failed',
  'camera-blocked': 'On · sound only, camera blocked'
}

/** What is known may be over: true if it couldn't be checked, 'checking' while the answer is on its way. */
export type Staleness = boolean | 'checking'

/**
 * Whether a nursery's device is on, as a phone shows it. Only "Ready" suggests
 * that it will stream, and only its own device can say that.
 */
export const presenceLabel = (nursery: Pick<Nursery, 'online' | 'lastSeenAt' | 'capture'>, stale: Staleness = false, now = Date.now()): string => {
  if (stale === 'checking') return 'Checking…'
  if (stale || nursery.online === null) return 'Can’t check right now'
  if (nursery.online) return !nursery.capture ? 'On' : nursery.capture === 'ready' ? 'Ready' : ON_BUT[nursery.capture]
  return nursery.lastSeenAt ? `Off · last seen ${timeAgo(nursery.lastSeenAt, now)}` : 'Off'
}
/** Nothing is known to be wrong, but it can't promise either. */
export const isUnsure = (nursery: Pick<Nursery, 'online' | 'capture'>, stale: Staleness = false): boolean =>
  !stale && nursery.online === true && nursery.capture === 'unsure'
export const isReady = (nursery: Pick<Nursery, 'online' | 'capture'>, stale: Staleness = false): boolean =>
  !stale && nursery.online === true && nursery.capture === 'ready'

import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { OutOfReach } from './direct/homeOnly'

// Bridge to ios/App/App/MonitorAudioPlugin.swift. On iOS the parent's nursery
// audio plays natively, so it keeps going with the phone locked (the web view
// is frozen in the background) and mixes with other apps' audio. The web view
// only shows video there.

/**
 * 'paused': Background sound is off and the app is in the background, so the
 * nursery is not playing and the drop alarm is off until the app is opened.
 */
export type NativeMonitorAudioState = 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'paused'

export interface NativeMonitorAudioStatus {
  state: NativeMonitorAudioState
  muted: boolean
  /** The nursery is in the room and sending audio. */
  nurseryPresent: boolean
  /** The nursery or the connection has been gone for over 30s: the parent was sent a notification. Builds without `lostSoundRing` also ring from here on. */
  alerting: boolean
  /** The alarm sounds for this room: gone for 2 minutes, and `lostSoundRing` is on. */
  ringing?: boolean
  /**
   * "Ring if the sound stays gone for 2 minutes", as the app has it stored.
   * Absent: an older build, which always rings after 30s and has no setting.
   */
  lostSoundRing?: boolean
  /** "Tell me when a room gets loud", as the app has it stored. Absent: a build that can't. */
  loudAlerts?: boolean
  /** This device's notifications make no sound: an iPad. Sent together with `loudAlerts`. */
  silentNotifications?: boolean
  /** The room is loud now. Only with `loudAlerts` on, and never while the room is lost. */
  loud?: boolean
  /**
   * Whether iOS shows RiseLight's notifications. 'unanswered': the parent hasn't
   * answered iOS's question. Absent from older builds, and until iOS has said.
   */
  notifications?: 'allowed' | 'unanswered' | 'off'
  /** The server refused this device (401/403); the plugin stopped for good. */
  accessRemoved: boolean
  /** Which device that was: after linking again it may be the one before. Absent from older builds. */
  refusedDeviceId?: string
  /** `nurseryId` was removed from the family; the plugin stopped, without an alarm. */
  nurseryRemoved?: boolean
  /** Stopped: this phone never got to `nurseryId`, whose family watches on the home Wi-Fi alone. `start` tries again. */
  outOfReach?: OutOfReach
  /**
   * False when RiseLight's notifications are turned off in iOS Settings (or
   * kept off the Lock Screen, or out of Time Sensitive), so the monitor's
   * warnings (drop, removal, the app no longer running) can't reach a locked
   * phone. Re-read on start and whenever the app becomes active while running. Absent from builds before it was added: treat that as allowed.
   */
  notificationsAllowed?: boolean
  /** The room native audio is on, once the server confirmed it. */
  nurseryId?: string
  nurseryName?: string
  /**
   * About a room started with `alongside`: `nurseryId` always says which, and
   * the fields below say what is really coming from it.
   */
  alongside?: boolean
  /** Its sound arrives from a live microphone and plays, unless muted here. False during a call. */
  heard?: boolean
  /** Sound arrives, but only digital silence. */
  microphoneSilent?: boolean
  /** It was heard at some point since it was started. */
  heardBefore?: boolean
  /** While `alerting`: when it was last heard, or began to be expected (ms since 1970). */
  lostSince?: number
  /** A parent talks to the room, on this phone or another, so nobody hears it meanwhile. */
  talks?: 'you' | 'someone'
  /** The sound comes straight from the iPad over the home Wi-Fi. Absent while it is LiveKit's. */
  direct?: boolean
  /** iOS doesn't let RiseLight reach the iPad over the home Wi-Fi, so LiveKit plays, where the family has it. */
  localNetworkBlocked?: boolean
}

/** What Apple's sound classifier made of a room, by how the phone was meanwhile. Empty before the first test. */
export type DetectorTestResult = Partial<Record<'open' | 'background' | 'locked', { seconds: number; answers: number; cries: number; failures: number }>> & { lastFailure?: string }

/** 'waiting': iOS hasn't told the app yet, which can take minutes after the device started. Undefined: an older build, or nothing is listening. */
export type NotificationsHere = NonNullable<NativeMonitorAudioStatus['notifications']> | 'waiting'
export const notificationsHere = (status: NativeMonitorAudioStatus | null | undefined): NotificationsHere | undefined =>
  !status || status.state === 'stopped' || status.lostSoundRing === undefined ? undefined : status.notifications ?? 'waiting'

/** What to tell a parent whose settings keep the monitor's warnings from a locked phone. */
export const NOTIFICATIONS_OFF = "RiseLight's notifications are off, hidden from the Lock Screen, or not Time Sensitive, so this phone can't warn you if the monitor stops. Turn on Allow Notifications, Lock Screen and Time Sensitive Notifications in Settings > Notifications > RiseLight."

/** Everything still works, through the internet. */
export const LOCAL_NETWORK_OFF = "This phone doesn't let RiseLight use your home Wi-Fi directly, so the nursery plays through the internet instead. To change that, turn on Local Network in Settings > Apps > RiseLight."
/** The same for a family that has nothing else. */
export const LOCAL_NETWORK_NEEDED = 'This phone doesn’t let RiseLight use your home Wi-Fi, so it can’t hear the nursery. Turn on Local Network in Settings > Apps > RiseLight.'

export interface MonitorAudioPlugin {
  /** Joins the room audio-only. The credential is held in memory only; the plugin fetches its own media tokens. */
  /**
   * `nurseryId` picks the room (omitted: the device's home nursery). Pass it
   * only for a room the parent chose: it arms the drop alarm from the start, so
   * a room that never sends sound alarms after 30s. Starting with a different
   * one while running switches to it, and the old room goes silent at once. `nurseryName` goes into alerts; pass it only
   * when the family has more than one nursery. `muted` replaces the current
   * mute state (omitted: kept).
   *
   * `alongside` (needs `nurseryId`): adds the room to the others started this
   * way, each with a connection, alarm and status of its own. Without it, the
   * room is the only one from here on.
   *
   * `readmitted`: the server has let this device in again since it was refused,
   * so the app may ask again too.
   */
  start(options: { apiBase: string; deviceId: string; secret: string; nurseryId?: string; nurseryName?: string; muted?: boolean; alongside?: boolean; readmitted?: boolean }): Promise<NativeMonitorAudioStatus>
  /** Renames the room in alerts, if `nurseryId` is the one playing. null goes back to the unnamed wording. */
  setNurseryName(options: { nurseryId: string; name: string | null }): Promise<void>
  /** Everything, or just one room that was started alongside. */
  stop(options?: { nurseryId: string }): Promise<void>
  /** Leaves the room (every one, if none is named) and asks the server for it again, for when it may have been removed. */
  recheck(options?: { nurseryId: string }): Promise<void>
  /** Without `nurseryId`: every room. It changes only what is heard, never what is checked. */
  setMuted(options: { muted: boolean; nurseryId?: string }): Promise<void>
  /**
   * The parent holds the talk button for this room, or let go. It isn't heard
   * here meanwhile, which changes neither `muted` nor what is checked. The app
   * ends it by itself, with the page's microphone, when it goes to the
   * background, at a call, and after 65 seconds. After each talk it takes the
   * phone's sound back for every room, and warns if it can't.
   */
  setTalking(options: { talking: boolean; nurseryId: string }): Promise<void>
  /**
   * Background sound. On: audio keeps playing when the app is in the background
   * or the phone is locked. Off: it plays only while the app is open (it
   * suspends in the background and resumes on return). Call before `start`.
   */
  setBackgroundAudio(options: { enabled: boolean }): Promise<void>
  /**
   * Listening boost: linear gain on the nursery's audio, 1 (as sent) to 10
   * (+20 dB). Native backs it off whenever a loud sound would clip.
   * `nurseryId`: only that room's, kept for whenever it plays. Without it: every
   * room that has none of its own. An app from before `nurseryId` ignores it and
   * applies the gain to every room.
   */
  setBoost(options: { gain: number; nurseryId?: string }): Promise<void>
  /**
   * "Ring if the sound stays gone for 2 minutes" on this device. The app keeps
   * both; never sent means off. A `nursery` never makes a sound, whatever
   * `enabled` says. Older builds don't have it (see `lostSoundRing`).
   */
  setLostSoundRing(options: { enabled: boolean; nursery: boolean }): Promise<void>
  /**
   * "Tell me when a room gets loud" on this device, for every room: a normal
   * notification while the app isn't open. The app keeps it; never sent means
   * off, and a nursery never sends one. Older builds don't have it (see `loudAlerts`).
   */
  setLoudAlerts(options: { enabled: boolean }): Promise<void>
  /** The alarm's beeps once, next to the room's sound. Nothing on a nursery, or while the ring is off. Not in older builds. */
  playRingSample(): Promise<{ played: boolean }>
  /** Counts for ten minutes whether Apple's sound classifier goes on on a locked phone. It decides nothing. False if no room plays. */
  startDetectorTest(): Promise<{ started: boolean }>
  detectorTestResult(): Promise<DetectorTestResult>
  /** Asks iOS's question about notifications, or once it is answered opens RiseLight's page in Settings. Not in older builds. */
  allowNotifications(): Promise<void>
  /**
   * How loud a room is just now, before volume (1 is full scale), for the level on
   * the page. No `level` while nothing of it plays here: muted, lost, or during a call.
   */
  getLevel(options: { nurseryId?: string }): Promise<{ level?: number }>
  /** Of the only room; rooms next to each other are reported by `statusChange`. */
  getStatus(): Promise<NativeMonitorAudioStatus>
  /** 'nursery' allows microphone capture; 'light' is plain playback (plays on silent). */
  setAudioMode(options: { mode: 'light' | 'nursery' }): Promise<void>
  /** Whether a light sound or the chime plays from the page: until it is over, the app doesn't give the phone's sound back. */
  setLightSound(options: { playing: boolean }): Promise<void>
  /** The system's own answer, which never prompts. 'prompt': not asked yet. */
  getCapturePermission(): Promise<Record<'camera' | 'microphone', 'granted' | 'denied' | 'prompt'>>
  /** Takes scheduled local notifications back, like LocalNotifications.cancel, but without holding up any other plugin call. */
  cancelScheduled(options: { ids: number[] }): Promise<void>
  addListener(event: 'statusChange', listener: (status: NativeMonitorAudioStatus) => void): Promise<PluginListenerHandle>
}

export const MonitorAudio = registerPlugin<MonitorAudioPlugin>('MonitorAudio')

export const usesNativeMonitorAudio = (): boolean =>
  typeof window !== 'undefined' && Capacitor.getPlatform() === 'ios' && Capacitor.isPluginAvailable('MonitorAudio')

/** Tells iOS whether this device is acting as the nursery. A no-op everywhere else. */
export const setNativeAudioMode = async (mode: 'light' | 'nursery'): Promise<void> => {
  if (!usesNativeMonitorAudio()) return
  try {
    await MonitorAudio.setAudioMode({ mode })
  } catch {
    // Never let an audio-session hiccup stop the nursery or the light.
  }
}

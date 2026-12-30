import type { NativeMonitorAudioStatus } from './nativeMonitorAudio'

/**
 * What a lost sound would do with the phone locked, best first. 'silent': nothing
 * would tell. 'unsure': a room isn't heard now, so nothing can be promised.
 * 'stops': the sound itself ends, as in every browser.
 */
const ORDER = ['rings', 'notifies', 'silent', 'unsure', 'stops'] as const
export type LockedPhone = typeof ORDER[number]

/** iPhone app: about one room, by what native says of it now. `mayRing`: this device isn't kept quiet (useLostSoundRing.ts). */
export const lockedPhone = (status: Readonly<NativeMonitorAudioStatus> | null | undefined, mayRing: boolean): LockedPhone => {
  if (!status || status.state !== 'connected' || !status.nurseryPresent || status.alerting || status.accessRemoved || status.heard === false) return 'unsure'
  // Builds without the setting always ring.
  if (status.lostSoundRing === undefined || (status.lostSoundRing && mayRing)) return 'rings'
  // Not while iOS hasn't answered. The other warnings need more than this one (NurseryAudioController.swift).
  return status.notifications === 'allowed' ? 'notifies' : 'silent'
}

/** Several rooms are only as safe as the worst of them. */
export const worstLocked = (rooms: readonly LockedPhone[]): LockedPhone => ORDER[Math.max(-1, ...rooms.map(room => ORDER.indexOf(room)))] ?? 'unsure'

/**
 * A call is always named: about one room, native doesn't say that one has the
 * sound now (`heard` comes only with several), so the page can't take it back then.
 * Under the button in •••, on the dark screen, and there once the screen may turn off.
 */
export const LOCKED_WORDS: Record<LockedPhone, { more: string; dark: string; sleepy: string }> = {
  rings: {
    more: 'You can also lock the phone: the sound and its alerts go on, but a phone call stops them.',
    dark: 'The screen is kept on.',
    sleepy: 'This screen may turn off. The sound and its alerts go on, but a phone call stops them.'
  },
  notifies: {
    more: 'You can also lock the phone: the sound goes on, but a phone call stops it. If it is lost you get a notification, which a Focus can hide.',
    dark: 'The screen is kept on.',
    sleepy: 'This screen may turn off. The sound goes on, but a phone call stops it. If it is lost you get a notification, which a Focus can hide.'
  },
  silent: {
    more: 'With the phone locked the sound goes on, but a phone call stops it, and nothing would alert you if it is lost.',
    dark: 'The screen is kept on. With the phone locked, nothing would alert you if the sound is lost.',
    sleepy: 'This screen may turn off. The sound goes on, but a phone call stops it, and nothing would alert you if it is lost.'
  },
  unsure: {
    more: 'Don’t count on a locked phone now: not everything here is being heard.',
    dark: 'The screen is kept on. Don’t count on a locked phone now.',
    sleepy: 'This screen may turn off, and not everything here is being heard.'
  },
  stops: {
    more: 'Locking the phone is different: it stops the sound and its warnings.',
    dark: 'The screen is kept on. Don’t lock the phone: that stops the sound and its warnings.',
    sleepy: 'This screen may turn off, and the sound with it.'
  }
}

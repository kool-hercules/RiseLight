import { readonly, ref } from 'vue'
import { MonitorAudio, type NativeMonitorAudioStatus } from '../utils/nativeMonitorAudio'

// "Tell me when a room gets loud", for every room on this phone. The iPhone app
// listens, notifies and keeps the choice; the page only shows what it says. A
// browser can't: it stops when the phone locks.

/** Null where it can't be chosen: in a browser, and in builds of the app without it. */
const on = ref<boolean | null>(null)
/** An iPad, whose notifications make no sound. */
const silent = ref(false)
let choice = 0
let sending = false

export const useLoudAlerts = () => ({
  on: readonly(on),
  silent: readonly(silent),
  /** What the app reports about any room, or none: it is one choice for all. */
  note: (status: Pick<NativeMonitorAudioStatus, 'loudAlerts' | 'silentNotifications'>): void => {
    if (status.silentNotifications !== undefined) silent.value = status.silentNotifications
    // Not while a tap is on its way, which a report from before it must not undo.
    if (status.loudAlerts !== undefined && !sending) on.value = status.loudAlerts
  },
  set: async (enabled: boolean): Promise<void> => {
    if (on.value === null) return
    const current = ++choice
    const before = on.value
    on.value = enabled
    sending = true
    try {
      await MonitorAudio.setLoudAlerts({ enabled })
    } catch {
      if (current === choice) on.value = before
    } finally {
      if (current === choice) sending = false
    }
  }
})

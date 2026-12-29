import { onBeforeUnmount, watch, type Ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import { LocalNotifications } from '@capacitor/local-notifications'
import type { Settings } from '../types'
import { ALARM_IDS, planAlarms, type AlarmPlan } from '../utils/alarm'
import { MonitorAudio, usesNativeMonitorAudio } from '../utils/nativeMonitorAudio'
import { readOverride } from '../utils/override'
import { getBrowserStorage, type StorageLike } from '../utils/safeStorage'
import { readStoredSettings } from '../utils/settings'
import type { NightLightRuntime } from './useNightLight'

// Fires an "okay to get up" local notification at each of the next seven
// okay-to-wake moments — even when the app is closed or the screen is locked.
// This is a native-only capability (the reason to ship the Capacitor shell); on
// the web PWA every method is a silent no-op, so the same code runs everywhere.
//
// Re-synced whenever settings or the override change, when the app returns
// to the foreground, and once the earliest scheduled alarm has passed (so a
// device left on screen for days never runs out of alarms). The chime toggle decides whether they make a sound: off
// still posts the notification, just silently.

// Android 8+ takes sound from the channel, so keep one audible and one quiet.
const CHANNEL_AUDIBLE = 'riselight-wake'
const CHANNEL_QUIET = 'riselight-wake-quiet'

let channelsReady = false
// Serialize syncs so overlapping triggers can't interleave cancel/schedule.
let syncing: Promise<void> = Promise.resolve()

const isNativeApp = (): boolean => typeof window !== 'undefined' && Capacitor.isNativePlatform()

const ensureChannels = async (): Promise<void> => {
  if (channelsReady || Capacitor.getPlatform() !== 'android') {
    return
  }
  try {
    await LocalNotifications.createChannel({ id: CHANNEL_AUDIBLE, name: 'Okay to get up', importance: 4 })
    await LocalNotifications.createChannel({ id: CHANNEL_QUIET, name: 'Okay to get up (silent)', importance: 2 })
    channelsReady = true
  } catch {
    // Falls back to the default channel.
  }
}

const cancel = async (ids: readonly number[] = ALARM_IDS): Promise<void> => {
  if (!isNativeApp()) {
    return
  }
  try {
    if (usesNativeMonitorAudio()) await MonitorAudio.cancelScheduled({ ids: [...ids] })
    else await LocalNotifications.cancel({ notifications: ids.map(id => ({ id })) })
  } catch {
    // Nothing scheduled, or the platform rejected — never fatal.
  }
}

const schedule = async (plan: AlarmPlan, audible: boolean): Promise<void> => {
  await ensureChannels()

  try {
    await LocalNotifications.schedule({
      notifications: plan.map(({ id, at }) => ({
        id,
        title: 'Good morning! ☀️',
        body: "It's okay to get up now.",
        schedule: { at },
        // iOS: no `sound` = silent; an unknown name falls back to the default sound.
        sound: audible ? 'default' : undefined,
        channelId: channelsReady ? (audible ? CHANNEL_AUDIBLE : CHANNEL_QUIET) : undefined
      }))
    })
  } catch {
    // A failed schedule must never break the light.
  }
}

const renewNow = async (): Promise<void> => {
  const storage = getBrowserStorage()
  // Only looks: changing what is stored is for the light itself.
  const look: StorageLike = { getItem: key => storage?.getItem(key) ?? null, setItem: () => undefined, removeItem: () => undefined }
  const { settings, status } = readStoredSettings(storage && look)
  if (status !== 'stored') return
  try {
    if ((await LocalNotifications.checkPermissions()).display !== 'granted') return
  } catch {
    return
  }
  const now = new Date()
  const plan = planAlarms(now, settings, readOverride(look, now))
  // Each replaces the one with its number, so there is no moment without any:
  // iOS can take long to answer, and the app may be closed by then.
  if (plan.length > 0) await schedule(plan, settings.chimeEnabled)
  const over = ALARM_IDS.filter(id => !plan.some(alarm => alarm.id === id))
  if (over.length > 0) await cancel(over)
}

/**
 * The next seven from now, as the light would plan them, for an app that opens
 * without its light. Leaves everything alone unless the settings can be read,
 * and asks for nothing.
 */
export const renewWakeAlarms = (): Promise<void> => {
  if (isNativeApp()) syncing = syncing.then(renewNow, renewNow)
  return syncing
}

export const useWakeAlarm = (
  runtime: Pick<NightLightRuntime, 'currentTime' | 'override'>,
  settings: Readonly<Ref<Settings>>
) => {
  const isNative = isNativeApp()
  let permissionGranted: boolean | null = null

  const ensurePermission = async (): Promise<boolean> => {
    if (permissionGranted !== null) {
      return permissionGranted
    }
    try {
      const status = await LocalNotifications.checkPermissions()
      if (status.display === 'granted') {
        permissionGranted = true
      } else if (status.display === 'denied') {
        permissionGranted = false
      } else {
        const requested = await LocalNotifications.requestPermissions()
        permissionGranted = requested.display === 'granted'
      }
    } catch {
      permissionGranted = false
    }
    return permissionGranted
  }

  // The earliest alarm in the last plan; once the clock passes it, top up.
  let resyncAfter = Infinity

  const syncNow = async (): Promise<void> => {
    if (!isNative) {
      return
    }

    // Use the runtime clock so a dev clock is honored consistently.
    const plan = planAlarms(runtime.currentTime.value, settings.value, runtime.override.value)
    resyncAfter = plan.length > 0 ? Math.min(...plan.map(({ at }) => at.getTime())) : Infinity
    await cancel()
    if (plan.length === 0 || !(await ensurePermission())) {
      return
    }
    await schedule(plan, settings.value.chimeEnabled)
  }

  const sync = (): Promise<void> => {
    syncing = syncing.then(syncNow, syncNow)
    return syncing
  }

  // Only the fields that move an okay-to-wake time (or its sound), so slider
  // drags elsewhere don't churn native scheduling.
  const alarmKey = (): string => {
    const { schedule, wakeDuration, awakeHoldMinutes, autoSchedule, chimeEnabled } = settings.value
    return JSON.stringify([schedule, wakeDuration, awakeHoldMinutes, autoSchedule, chimeEnabled])
  }

  watch(
    [() => runtime.override.value, alarmKey],
    () => void sync(),
    { immediate: true }
  )

  watch(
    () => runtime.currentTime.value.getTime() > resyncAfter,
    passed => {
      if (passed) {
        resyncAfter = Infinity
        void sync()
      }
    }
  )

  const handleVisibility = (): void => {
    if (document.visibilityState === 'visible') {
      void sync()
    }
  }

  if (isNative) {
    document.addEventListener('visibilitychange', handleVisibility)
  }

  onBeforeUnmount(() => {
    if (isNative) {
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  })

  return { sync, cancel: () => cancel() }
}

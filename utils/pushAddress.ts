import { Capacitor, type PluginListenerHandle } from '@capacitor/core'

// Where Apple delivers notifications to this phone. Only the iPhone app has one.

/** `kind`: other kinds of phone may get addresses of their own later. */
export interface PushAddress { kind: 'apple'; address: string }

const ANSWER_LIMIT_MS = 15_000

export const canHavePush = (): boolean => Capacitor.getPlatform() === 'ios'

/** iOS puts its question on the screen only once. After that, only the Settings app can change the answer. */
export const mayAskForPush = async (): Promise<boolean> => {
  if (!canHavePush()) return false
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications')
    return (await PushNotifications.checkPermissions()).receive.startsWith('prompt')
  } catch {
    return false
  }
}

/** Whether this phone shows alerts. Yes if it can't say. */
export const showsAlerts = async (): Promise<boolean> => {
  if (!canHavePush()) return false
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications')
    return (await PushNotifications.checkPermissions()).receive === 'granted'
  } catch {
    return true
  }
}

/** Takes what this app still shows off the lock screen. The push plugin does that only after register(), this one always. */
export const clearDeliveredAlerts = async (): Promise<void> => {
  try {
    const { LocalNotifications } = await import('@capacitor/local-notifications')
    await LocalNotifications.removeAllDeliveredNotifications()
  } catch {
    // They stay until somebody swipes them away.
  }
}

/** Nothing reaches this phone any more, whatever address our server still has. Until pushAddress() is asked again. */
export const stopPush = async (): Promise<void> => {
  const { PushNotifications } = await import('@capacitor/push-notifications')
  await PushNotifications.unregister()
}

/**
 * This phone's address, 'refused' without permission for notifications, or null if there
 * was no answer. It can change, so it is asked for again each time the app opens: with
 * `mayAsk` false, which never puts a question on the screen.
 */
export const pushAddress = async (mayAsk: boolean): Promise<PushAddress | 'refused' | null> => {
  if (!canHavePush()) return null
  const listening: Promise<PluginListenerHandle>[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications')
    const { receive } = mayAsk ? await PushNotifications.requestPermissions() : await PushNotifications.checkPermissions()
    if (receive !== 'granted') return 'refused'
    const answer = new Promise<PushAddress | null>(resolve => {
      listening.push(
        PushNotifications.addListener('registration', ({ value }) => resolve({ kind: 'apple', address: value.toLowerCase() })),
        PushNotifications.addListener('registrationError', () => resolve(null))
      )
      timer = setTimeout(() => resolve(null), ANSWER_LIMIT_MS)
    })
    await Promise.all(listening)
    await PushNotifications.register()
    return await answer
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    for (const one of listening) void one.then(handle => handle.remove()).catch(() => undefined)
  }
}

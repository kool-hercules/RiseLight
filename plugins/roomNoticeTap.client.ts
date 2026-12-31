import { Capacitor } from '@capacitor/core'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { tappedRoom } from '../utils/roomNotice/tappedRoom'

// A tapped notification of sound or motion opens its room. The one that started the
// app is kept by the plugin until this listens.

export default defineNuxtPlugin(nuxtApp => {
  if (Capacitor.getPlatform() !== 'ios') return
  const router = useRouter()

  const listen = async (): Promise<void> => {
    const { PushNotifications } = await import('@capacitor/push-notifications')
    await PushNotifications.addListener('pushNotificationActionPerformed', async ({ actionId, notification }) => {
      const id: unknown = notification.data?.nurseryId
      if (actionId !== 'tap' || typeof id !== 'string' || !id) return
      const credentials = useMonitorCredential()
      await credentials.load()
      // A nursery stays on its light, and a phone that left its family has no rooms.
      if (!credentials.credential.value || credentials.credential.value.role === 'monitor') return
      // The title is the room's name. The server says it again once the room opens.
      tappedRoom.value = { id, displayName: notification.title ?? '' }
      if (router.currentRoute.value.path.replace(/\/$/, '') !== '/monitor') void router.push('/monitor/')
    })
  }
  // Without it a tap only opens the app. An error here would put Nuxt's own page in
  // place of the rooms.
  nuxtApp.hook('app:mounted', () => listen().catch(() => undefined))
})

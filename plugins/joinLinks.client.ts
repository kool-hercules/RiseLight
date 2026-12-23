import { Capacitor } from '@capacitor/core'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { usePendingJoin } from '../composables/usePendingJoin'
import { joinLinkNotice, offerJoinInvite, parseJoinPayload } from '../utils/joinInvite'

// Two ways an invited person comes back to the join screen: the iOS app being
// opened by an invitation link (a universal link), and opening RiseLight again
// while a request to join is still waiting for approval.

// The link that launched the app stays readable until the app quits, so a web
// view that reloads must not open it a second time.
const LAUNCH_HANDLED_KEY = 'riselight-launch-link-handled'

export default defineNuxtPlugin(nuxtApp => {
  const router = useRouter()

  const openLink = async (url: string): Promise<boolean> => {
    const invite = parseJoinPayload(url)
    if (!invite) return false
    // Going to the join screen would close the nursery's camera or a parent's
    // live view, only to say this device can't use the invitation.
    const credentials = useMonitorCredential()
    await credentials.load()
    if (credentials.credential.value) {
      joinLinkNotice.value = true
      return true
    }
    offerJoinInvite(invite)
    void router.push('/join/')
    return true
  }

  const resume = async (): Promise<void> => {
    if (router.currentRoute.value.path !== '/') return
    const waiting = await usePendingJoin().load()
    // Never on a device that already has a role, above all the nursery.
    if (!waiting || useMonitorCredential().credential.value || router.currentRoute.value.path !== '/') return
    // Long unanswered: the light wins. The join screen still explains it.
    if (Date.parse(waiting.expiresAt) <= Date.now()) return
    void router.replace('/join/')
  }

  nuxtApp.hook('app:mounted', async () => {
    if (!Capacitor.isNativePlatform()) {
      await resume()
      return
    }
    const { App } = await import('@capacitor/app')
    let opened = false
    await App.addListener('appUrlOpen', ({ url }) => {
      if (parseJoinPayload(url)) opened = true
      void openLink(url)
    })
    const launch = await App.getLaunchUrl().catch(() => undefined)
    if (launch?.url && !opened && !sessionStorage.getItem(LAUNCH_HANDLED_KEY)) opened = await openLink(launch.url)
    sessionStorage.setItem(LAUNCH_HANDLED_KEY, '1')
    if (!opened) await resume()
  })
})

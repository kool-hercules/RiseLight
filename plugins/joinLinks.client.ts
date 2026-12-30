import { Capacitor } from '@capacitor/core'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { joinLinkNotice, offerJoinInvite, parseJoinPayload } from '../utils/joinInvite'

// The iOS app opened by an invitation link (a universal link). A request that
// still waits for approval is found by composables/useStartPage.ts.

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

  nuxtApp.hook('app:mounted', async () => {
    if (!Capacitor.isNativePlatform()) return
    const { App } = await import('@capacitor/app')
    let opened = false
    await App.addListener('appUrlOpen', ({ url }) => {
      if (parseJoinPayload(url)) opened = true
      void openLink(url)
    })
    const launch = await App.getLaunchUrl().catch(() => undefined)
    if (launch?.url && !opened && !sessionStorage.getItem(LAUNCH_HANDLED_KEY)) await openLink(launch.url)
    sessionStorage.setItem(LAUNCH_HANDLED_KEY, '1')
  })
})

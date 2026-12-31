import { Capacitor } from '@capacitor/core'
import type { DeviceCredential } from '../types/monitor'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { useNurseries } from '../composables/useNurseries'
import { useStartPage } from '../composables/useStartPage'
import { joinLinkNotice, offerJoinInvite, parseJoinPayload } from '../utils/joinInvite'

// The iOS app opened by an invitation link (a universal link). A request that
// still waits for approval is found by composables/useStartPage.ts.

// The link that launched the app stays readable until the app quits, so a web
// view that reloads must not open it a second time.
const LAUNCH_HANDLED_KEY = 'riselight-launch-link-handled'

export default defineNuxtPlugin(nuxtApp => {
  const router = useRouter()
  let opened = 0

  const openLink = async (url: string): Promise<boolean> => {
    const invite = parseJoinPayload(url)
    if (!invite) return false
    // Going to the join screen would close the nursery's camera or a parent's
    // live view, only to say this device can't use the invitation.
    // Unless its access has ended: then the invitation is the way back.
    const mine = ++opened
    const credentials = useMonitorCredential()
    await credentials.load()
    const credential = credentials.credential.value
    if (credential?.role === 'monitor') {
      // Kept for a phone that is used to watch instead (NurseryToWatch.vue).
      if (useStartPage().isPhoneHere()) offerJoinInvite(invite)
      joinLinkNotice.value = true
      return true
    }
    if (credential) {
      joinLinkNotice.value = 'checking'
      const access = await useNurseries().checkAccess(credential as DeviceCredential)
      // Closed meanwhile, or another link was opened.
      if (mine !== opened || joinLinkNotice.value !== 'checking') return true
      joinLinkNotice.value = access === 'refused' ? false : access === 'allowed' || 'unchecked'
      if (access !== 'refused') return true
    }
    offerJoinInvite(invite)
    void router.push('/join/')
    return true
  }

  nuxtApp.hook('app:mounted', async () => {
    if (!Capacitor.isNativePlatform()) return
    const { App } = await import('@capacitor/app')
    let linked = false
    await App.addListener('appUrlOpen', ({ url }) => {
      if (parseJoinPayload(url)) linked = true
      void openLink(url)
    })
    const launch = await App.getLaunchUrl().catch(() => undefined)
    if (launch?.url && !linked && !sessionStorage.getItem(LAUNCH_HANDLED_KEY)) await openLink(launch.url)
    sessionStorage.setItem(LAUNCH_HANDLED_KEY, '1')
  })
})

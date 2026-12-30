import { watch } from 'vue'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { useStartPage } from '../composables/useStartPage'

export default defineNuxtPlugin(() => {
  const router = useRouter()
  const { guard } = useStartPage()
  addRouteMiddleware('start-page', async to => {
    const next = await guard(to)
    if (next) return navigateTo(next, { replace: true })
  }, { global: true })

  // Storage answered late, or another tab made this device a nursery.
  const { credential } = useMonitorCredential()
  watch(() => credential.value?.role === 'monitor', nursery => {
    if (nursery && router.currentRoute.value.matched.length && router.currentRoute.value.path !== '/') void router.replace('/')
  })
})

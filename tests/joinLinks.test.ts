// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const app = vi.hoisted(() => ({ open: null as null | ((event: { url: string }) => void), launch: undefined as { url: string } | undefined }))
const credential = ref<unknown>(null)
const router = { currentRoute: { value: { path: '/' } }, push: vi.fn(async () => undefined), replace: vi.fn(async () => undefined) }

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' } }))
vi.mock('@capacitor/app', () => ({ App: {
  addListener: async (_: string, open: (event: { url: string }) => void) => { app.open = open },
  getLaunchUrl: async () => app.launch
} }))
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, load: async () => undefined }) }))
vi.mock('../composables/usePendingJoin', () => ({ usePendingJoin: () => ({ load: async () => null }) }))

const link = `https://riselight.netlify.app/join/#i=${'t'.repeat(43)}`
let mounted: () => Promise<void>

vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup)
vi.stubGlobal('useRouter', () => router)

import JoinLinkNotice from '../components/family/JoinLinkNotice.vue'
import { joinLinkNotice, offeredJoinInvite } from '../utils/joinInvite'

const start = async () => {
  const { default: plugin } = await import('../plugins/joinLinks.client') as unknown as { default: (nuxt: unknown) => void }
  plugin({ hook: (_: string, run: () => Promise<void>) => { mounted = run } })
  await mounted()
}

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  app.launch = undefined
  credential.value = null
  joinLinkNotice.value = false
  offeredJoinInvite.value = null
})

describe('an invitation link opened in the app', () => {
  it.each(['monitor', 'owner', 'viewer'])('leaves a device in use (%s) where it is, and says why', async role => {
    credential.value = { role }
    await start()
    app.open!({ url: link })
    await flushPromises()
    expect(router.push).not.toHaveBeenCalled()
    expect(router.replace).not.toHaveBeenCalled()
    expect(offeredJoinInvite.value).toBeNull()

    const wrapper = mount(JoinLinkNotice)
    expect(wrapper.text()).toContain('already in a family')
    await wrapper.find('button').trigger('click')
    expect(wrapper.text()).toBe('')
    wrapper.unmount()
  })

  it('does the same when the link is what launched the app', async () => {
    credential.value = { role: 'monitor' }
    app.launch = { url: link }
    await start()
    expect(joinLinkNotice.value).toBe(true)
    expect(router.push).not.toHaveBeenCalled()
  })

  it('opens the join screen on a device that is in no family', async () => {
    await start()
    app.open!({ url: link })
    await flushPromises()
    expect(router.push).toHaveBeenCalledWith('/join/')
    expect(offeredJoinInvite.value?.token).toBe('t'.repeat(43))
    expect(joinLinkNotice.value).toBe(false)
  })

  it('takes the notice down by itself', async () => {
    vi.useFakeTimers()
    joinLinkNotice.value = true
    const wrapper = mount(JoinLinkNotice)
    vi.advanceTimersByTime(15_000)
    expect(joinLinkNotice.value).toBe(false)
    wrapper.unmount()
    vi.useRealTimers()
  })
})

// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const app = vi.hoisted(() => ({ open: null as null | ((event: { url: string }) => void), launch: undefined as { url: string } | undefined }))
const credential = ref<unknown>(null)
const router = { currentRoute: { value: { path: '/' } }, push: vi.fn(async () => undefined), replace: vi.fn(async () => undefined) }

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' }, registerPlugin: () => ({}) }))
vi.mock('@capacitor/app', () => ({ App: {
  addListener: async (_: string, open: (event: { url: string }) => void) => { app.open = open },
  getLaunchUrl: async () => app.launch
} }))
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, load: async () => undefined }) }))
const nurseries = vi.hoisted(() => ({ getNurseries: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...nurseries }))
vi.mock('../composables/usePendingJoin', () => ({ usePendingJoin: () => ({ load: async () => null }) }))

const link = `https://riselight.netlify.app/join/#i=${'t'.repeat(43)}`
let mounted: () => Promise<void>

vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup)
vi.stubGlobal('useRouter', () => router)

import { useNurseries } from '../composables/useNurseries'
import { MonitorApiError } from '../utils/monitorApi'
import JoinLinkNotice from '../components/family/JoinLinkNotice.vue'
import { addNurseryWanted, joinLinkNotice, offeredJoinInvite } from '../utils/joinInvite'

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
  addNurseryWanted.value = false
  useNurseries().forget()
  nurseries.getNurseries.mockResolvedValue({ familyName: '', homeNurseryId: 'a', canManage: true, nurseries: [{ id: 'a', displayName: 'Leo', online: true }, { id: 'b', displayName: 'Maya', online: true }] })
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
    await wrapper.findAll('button').at(-1)!.trigger('click')
    expect(wrapper.text()).toBe('')
    wrapper.unmount()
  })

  describe('on a phone', () => {
    const refusal = () => new MonitorApiError(401, 'Device authorization failed')
    const openIt = async () => {
      credential.value = { deviceId: 'p', role: 'owner' }
      await start()
      app.open!({ url: link })
      await flushPromises()
    }
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('whose access has ended leads to the join screen, once the server has refused it twice', async () => {
      nurseries.getNurseries.mockRejectedValue(refusal())
      await openIt()
      const wrapper = mount(JoinLinkNotice)
      expect(wrapper.text()).toContain('Checking this phone’s access')
      expect(router.push).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(6_000)
      expect(router.push).toHaveBeenCalledWith('/join/')
      expect(offeredJoinInvite.value?.token).toBe('t'.repeat(43))
      expect(wrapper.text()).toBe('')
      wrapper.unmount()
    })

    it('that gets no answer stays where it is, and is not told that it is in a family', async () => {
      nurseries.getNurseries.mockRejectedValue(new MonitorApiError(503, 'down'))
      await openIt()
      const wrapper = mount(JoinLinkNotice)
      expect(wrapper.text()).toContain('Couldn’t check this phone’s access')
      expect(wrapper.text()).not.toContain('already in a family')
      expect(router.push).not.toHaveBeenCalled()
      wrapper.unmount()
    })

    it('stays where it is if the notice was closed meanwhile', async () => {
      nurseries.getNurseries.mockRejectedValue(refusal())
      await openIt()
      const wrapper = mount(JoinLinkNotice)
      await wrapper.find('button').trigger('click')
      await vi.advanceTimersByTimeAsync(6_000)
      expect(router.push).not.toHaveBeenCalled()
      wrapper.unmount()
    })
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

  it('names the rooms a phone would lose, stays until answered, and offers to add the iPad instead', async () => {
    credential.value = { deviceId: 'p', role: 'owner' }
    await start()
    app.open!({ url: link })
    const wrapper = mount(JoinLinkNotice)
    await flushPromises()
    expect(wrapper.text()).toContain('would stop showing Leo and Maya')
    await wrapper.findAll('button').find(button => button.text() === 'Add the iPad to my family instead')!.trigger('click')
    expect(addNurseryWanted.value).toBe(true)
    expect(router.push).toHaveBeenCalledWith('/monitor/')
    expect(offeredJoinInvite.value).toBeNull()
    wrapper.unmount()
  })

  it('warns plainly without names, and sends someone who cannot add iPads to those who can', async () => {
    credential.value = { deviceId: 'p', role: 'viewer' }
    nurseries.getNurseries.mockRejectedValue(new Error('offline'))
    joinLinkNotice.value = true
    const wrapper = mount(JoinLinkNotice)
    await flushPromises()
    expect(wrapper.text()).toContain('would stop showing every room in your family')
    expect(wrapper.text()).toContain('ask your family’s owner or an admin')
    expect(wrapper.findAll('button')).toHaveLength(1)
    wrapper.unmount()
  })

  it('takes the notice down by itself on a nursery device', async () => {
    vi.useFakeTimers()
    credential.value = { role: 'monitor' }
    joinLinkNotice.value = true
    const wrapper = mount(JoinLinkNotice)
    vi.advanceTimersByTime(15_000)
    expect(joinLinkNotice.value).toBe(false)
    wrapper.unmount()
    vi.useRealTimers()
  })
})

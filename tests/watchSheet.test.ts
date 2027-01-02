// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { defineComponent, nextTick, ref } from 'vue'
import WatchNotices from '../components/monitor/WatchNotices.vue'
import WatchSheet from '../components/monitor/WatchSheet.vue'
import { useNurseries } from '../composables/useNurseries'
import * as monitorApi from '../utils/monitorApi'
import { provideWatchPlaces } from '../composables/useWatchPlaces'

// Where the keyboard is while a sheet is open, and after it. The real page's
// sheets are in e2e/watching.spec.ts.
enableAutoUnmount(afterEach)
const Page = defineComponent({
  components: { WatchSheet },
  setup: () => ({ open: ref(false), back: ref<HTMLElement | null>(null) }),
  template: `<div><button ref="back" id="opener" @click="open = true">Open</button>
    <WatchSheet v-if="open" title="More" :opener="back" @close="open = false"><button id="one">One</button><button id="two">Two</button></WatchSheet></div>`
})
const key = (name: string, shiftKey = false) => {
  const event = new KeyboardEvent('keydown', { key: name, shiftKey, bubbles: true, cancelable: true })
  document.activeElement!.dispatchEvent(event)
  return event.defaultPrevented
}

it('keeps what is under it out of reach, but not the Stop of a ring that starts', async () => {
  const Watching = defineComponent({
    components: { WatchSheet },
    setup: () => ({ open: ref(false), ...provideWatchPlaces() }),
    template: `<div><div ref="alerts"><button v-if="open" id="stop">Stop</button></div><div ref="sheets"><div class="watch__view"><button id="under">Under</button></div><WatchSheet v-if="open" title="More" @close="open = false"><button id="last">Last</button></WatchSheet></div></div>`
  })
  const page = mount(Watching, { attachTo: document.body })
  ;(page.vm as unknown as { open: boolean }).open = true
  await vi.waitFor(() => expect(page.get('.watch__view').attributes('inert')).toBeDefined())
  key('Tab')
  expect(document.activeElement!.id).toBe('stop')
  key('Tab', true)
  expect(document.activeElement!.id).toBe('last')
  key('Tab')
  expect(document.activeElement!.id).toBe('stop')
  key('Escape')
  await nextTick()
  expect(page.get('.watch__view').attributes('inert')).toBeUndefined()
})

it('keeps Tab inside both ways, and gives the focus back', async () => {
  const page = mount(Page, { attachTo: document.body })
  await page.get('#opener').trigger('click')
  const sheet = page.get('[role=dialog]')
  const done = sheet.get('header button').element, last = page.get('#two').element as HTMLElement
  expect(document.activeElement!.textContent).toBe('More')
  expect(key('Tab', true)).toBe(true)
  expect(document.activeElement).toBe(last)
  expect(key('Tab')).toBe(true)
  expect(document.activeElement).toBe(done)
  key('Tab')
  expect(document.activeElement!.id).toBe('one')
  // Focus that got out comes back.
  ;(page.get('#opener').element as HTMLElement).focus()
  key('Tab')
  expect(document.activeElement).toBe(done)
  key('Escape')
  await nextTick()
  expect(page.find('[role=dialog]').exists()).toBe(false)
  await vi.waitFor(() => expect(document.activeElement!.id).toBe('opener'))
})

it('in the iPhone app promises nothing about a room it isn’t listening to, while the other plays on', () => {
  const show = (props: object) => mount(WatchNotices, { props: { inApp: true, ringSetting: false, backgroundSound: true, notificationsOff: false, localNetworkOff: false, rooms: [], ...props } }).text()
  expect(show({})).toContain('Keeps playing')
  expect(show({ notListeningTo: 'Blue room' })).toBe('This phone isn’t listening to Blue room, so nothing would alert you about it.')
})

it('says what iOS keeps from it: the internet plays instead only where the family has LiveKit', async () => {
  const text = () => mount(WatchNotices, { props: { inApp: true, ringSetting: false, backgroundSound: true, notificationsOff: false, localNetworkOff: true, rooms: [] } }).text()
  expect(text()).toContain('plays through the internet instead')
  vi.spyOn(monitorApi, 'getNurseries').mockResolvedValue({ familyName: '', homeNurseryId: 'm', canManage: true, homeOnly: true, nurseries: [] } as never)
  await useNurseries().refresh({ deviceId: 'd', secret: 's' } as never)
  expect(text()).toContain('can’t hear the nursery. Turn on Local Network in Settings > Apps > RiseLight.')
  expect(text()).not.toContain('internet')
  useNurseries().forget()
})

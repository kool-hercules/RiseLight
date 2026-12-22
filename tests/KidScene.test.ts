// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach } from 'vitest'
import KidScene from '../components/KidScene.vue'

enableAutoUnmount(afterEach)

const props = {
  state: 'night' as const,
  progress: 0.4,
  color: '#ffe6c7',
  brightness: 0.2,
  previewMode: null
}

describe('KidScene', () => {
  it('keeps every painting mounted and shows only the current one', async () => {
    const wrapper = mount(KidScene, { props })
    await flushPromises()
    const layers = wrapper.findAll('.kid-scene__layer')
    expect(layers.map(layer => layer.attributes('data-scene'))).toEqual(['bedtime', 'night', 'wake', 'awake'])
    expect(wrapper.findAll('.kid-scene__layer--active').map(layer => layer.attributes('data-scene'))).toEqual(['night'])
    expect(wrapper.find('img').attributes('srcset')).toContain('640w')
  })

  it('breathes only in the two sleeping paintings, and pauses under the parent controls', async () => {
    const wrapper = mount(KidScene, { props })
    await flushPromises()
    const breathing = wrapper.findAll('.kid-scene__frames').map(frames => frames.element.closest('[data-scene]')?.getAttribute('data-scene'))
    // A set of frames in both the tinted and the true-colour copy.
    expect(breathing).toEqual(['night', 'night', 'wake', 'wake'])
    for (const frames of wrapper.findAll('.kid-scene__frames')) {
      expect(frames.findAll('img')).toHaveLength(4)
    }
    expect(wrapper.find('.kid-scene').classes()).not.toContain('kid-scene--muted')
    await wrapper.setProps({ muted: true })
    expect(wrapper.find('.kid-scene').classes()).toContain('kid-scene--muted')
  })

  it('follows a preview over the live phase', () => {
    const wrapper = mount(KidScene, { props: { ...props, previewMode: 'awake' as const } })
    expect(wrapper.find('.kid-scene__layer--active').attributes('data-scene')).toBe('awake')
  })

  it('hides the picture while the light is idle but still loads it for tonight', async () => {
    const wrapper = mount(KidScene, { props: { ...props, state: 'inactive' as const } })
    await flushPromises()
    expect(wrapper.find('.kid-scene').classes()).toContain('kid-scene--idle')
    expect(wrapper.find('.kid-scene__layer--active').exists()).toBe(false)
    // Two copies of each painting, plus four breathing frames in each copy of
    // the two sleeping ones.
    expect(wrapper.findAll('img').length).toBe(8 + 2 * 2 * 4)
  })

  it('tints with the light colour and is hidden from assistive tech', () => {
    const wrapper = mount(KidScene, { props })
    const art = wrapper.find('.kid-scene__art')
    expect(art.attributes('style')).toContain('--scene-color: #ffe6c7')
    expect(wrapper.find('.kid-scene').attributes('aria-hidden')).toBe('true')
  })

  it('hides a painting that fails to load instead of showing a broken image', async () => {
    const wrapper = mount(KidScene, { props })
    await flushPromises()
    const night = () => wrapper.find('[data-scene="night"]')
    await night().find('img').trigger('error')
    expect(night().findAll('img')).toHaveLength(0)
  })
})

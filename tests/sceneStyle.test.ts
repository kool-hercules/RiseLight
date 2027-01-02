// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { useSettings } from '../composables/useSettings'
import { createDefaultSettings, parseSettingsJson, serializeSettings } from '../utils/settings'
import SettingsPanel from '../components/SettingsPanel.vue'
import type { Settings } from '../types'

const parsed = (settings: Record<string, unknown>) =>
  parseSettingsJson(JSON.stringify({ version: 3, settings }))!

describe('picture style setting', () => {
  it('defaults to the painted bunny, including for settings saved before the choice existed', () => {
    expect(createDefaultSettings().sceneStyle).toBe('painted')
    const old = parsed({ sceneEnabled: false })
    expect(old.sceneStyle).toBe('painted')
    expect(old.sceneEnabled).toBe(false)
  })

  it('keeps the line drawing once chosen, and ignores junk', () => {
    const settings = createDefaultSettings()
    settings.sceneStyle = 'lines'
    expect(parseSettingsJson(serializeSettings(settings))!.sceneStyle).toBe('lines')
    expect(parsed({ sceneStyle: 'crayon' }).sceneStyle).toBe('painted')
    expect(parsed({ sceneStyle: 3 }).sceneStyle).toBe('painted')
  })

  it('turns the picture off without forgetting the chosen style', () => {
    const store = useSettings()
    store.resetSettings()
    store.updatePicture('lines')
    expect(store.settings.value).toMatchObject({ sceneEnabled: true, sceneStyle: 'lines' })
    store.updatePicture('off')
    expect(store.settings.value).toMatchObject({ sceneEnabled: false, sceneStyle: 'lines' })
    store.updatePicture('painted')
    expect(store.settings.value).toMatchObject({ sceneEnabled: true, sceneStyle: 'painted' })
    store.updatePicture('crayon' as never)
    expect(store.settings.value).toMatchObject({ sceneEnabled: true, sceneStyle: 'painted' })
    store.resetSettings()
  })
})

describe('picture picker in Settings', () => {
  const mountPanel = async (patch: Partial<Settings>) => {
    const wrapper = mount(SettingsPanel, {
      props: { isOpen: true, settings: { ...createDefaultSettings(), ...patch }, previewMode: null },
      global: { stubs: { MonitorSettings: true } }
    })
    // The picture is chosen on a page of its own.
    await wrapper.get('[data-testid="appearance-link"]').trigger('click')
    return wrapper
  }
  const radios = (wrapper: Awaited<ReturnType<typeof mountPanel>>) =>
    wrapper.findAll('[aria-labelledby="picture-label"] [role="radio"]')

  it('offers bunny, line drawing and off, with the current choice checked', async () => {
    const wrapper = await mountPanel({ sceneStyle: 'lines' })
    expect(radios(wrapper).map(radio => radio.text())).toEqual(['Bunny', 'Line drawing', 'Off'])
    expect(radios(wrapper).map(radio => radio.attributes('aria-checked'))).toEqual(['false', 'true', 'false'])
  })

  it('shows off when the picture is hidden, whatever the saved style', async () => {
    const wrapper = await mountPanel({ sceneEnabled: false, sceneStyle: 'lines' })
    expect(radios(wrapper).map(radio => radio.attributes('aria-checked'))).toEqual(['false', 'false', 'true'])
  })

  it('emits the choice', async () => {
    const wrapper = await mountPanel({})
    await radios(wrapper)[1].trigger('click')
    await radios(wrapper)[2].trigger('click')
    expect(wrapper.emitted('update-picture')).toEqual([['lines'], ['off']])
  })
})

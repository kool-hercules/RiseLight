// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { useSettings } from '../composables/useSettings'
import { SETTINGS_STORAGE_KEY } from '../utils/settings'
import SettingsPanel from '../components/SettingsPanel.vue'
import { takeUnsaved } from '../utils/unsavedNote'
import { reactive } from 'vue'
import { useScheduleDraft } from '../composables/useScheduleDraft'
import { createDefaultSettings } from '../utils/settings'
import { resolvePhase, type Override } from '../utils/routine'
import type { Settings } from '../types'

const store = useSettings()
let wrapper: VueWrapper | null = null
const stored = () => JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY)!).settings as Settings
let persistFails = false
let persisted = 0

const open = async (props: Record<string, unknown> = {}) => {
  wrapper = mount(SettingsPanel, {
    attachTo: document.body,
    global: { stubs: { MonitorSettings: true } },
    props: {
      isOpen: true, previewMode: null, settings: store.settings.value, currentTime: new Date(2027, 0, 1, 21),
      persist: () => { persisted++; return !persistFails && store.saveSettings() },
      'onUpdate-day': store.updateDaySchedule, 'onUpdate-wind-down': store.updateWindDownMinutes,
      'onUpdate-wake-duration': store.updateWakeDuration, 'onUpdate-awake-hold': store.updateAwakeHoldMinutes,
      'onUpdate-toggle': store.updateToggle,
      ...props
    }
  })
  await flushPromises()
  return wrapper
}
const button = (name: string) => wrapper!.findAll('button').find(item => item.text() === name)
const click = async (name: string) => { await button(name)!.trigger('click'); await flushPromises() }
const edit = async (stage: string) => { await wrapper!.get(`button[data-stage="${stage}"]`).trigger('click'); await flushPromises() }
const text = () => wrapper!.text().replace(/\u202f/g, ' ')

beforeEach(() => {
  localStorage.clear()
  store.resetSettings()
  store.saveSettings()
  persistFails = false
  persisted = 0
})
afterEach(() => { wrapper?.unmount(); wrapper = null })

describe('the schedule screen', () => {
  it('opens clean: four pictures, no note about saving, only Done', async () => {
    await open()
    expect(wrapper!.findAll('button[data-stage]').map(item => item.attributes('data-stage'))).toEqual(['bedtime', 'night', 'wake', 'awake'])
    for (const time of ['7:10 PM', '7:30 PM', '6:30 AM', '7:00 AM', 'until 8:00 AM']) expect(text()).toContain(time)
    expect(text()).not.toMatch(/when you save|Unsaved/)
    expect(button('Done')).toBeDefined()
    expect(button('Save changes')).toBeUndefined()
  })

  it('changes nothing until Save, then only what was changed', async () => {
    await open()
    const before = localStorage.getItem(SETTINGS_STORAGE_KEY)
    await edit('night')
    await wrapper!.get('input[type="time"]').setValue('20:00')
    expect(text()).toContain('7:40 PM')
    expect(text()).toContain('Unsaved changes · Every night')
    expect(store.settings.value.schedule[0].bedtime).toBe('19:30')
    expect(localStorage.getItem(SETTINGS_STORAGE_KEY)).toBe(before)
    await click('Save changes')
    expect(stored().schedule).toEqual(Array.from({ length: 7 }, () => ({ bedtime: '20:00', okayTime: '07:00' })))
    expect(JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY)!).version).toBe(3)
    expect(persisted).toBe(1)
    // At 9 PM the light is on Stay in bed either way.
    expect(text()).toContain('Saved. Tonight stays the same.')
    await click('Undo')
    expect(stored().schedule[3].bedtime).toBe('19:30')
    expect(text()).toContain('Change undone.')
  })

  it('names the night again after saving', async () => {
    // Saturday 2 January 2027, 6:45 AM: Friday night is still on.
    await open({ currentTime: new Date(2027, 0, 2, 6, 45) })
    await edit('night')
    await wrapper!.get('input[type="time"]').setValue('20:00')
    expect(text()).toContain('This applies from Saturday night.')
    await click('Save changes')
    expect(text()).toContain('Saved. Tonight stays the same. This applies from Saturday night.')
  })

  it('Cancel puts everything back', async () => {
    await open()
    await edit('bedtime')
    await wrapper!.findAll('input[type="radio"]')[0].trigger('change')
    await click('Cancel')
    expect(text()).toContain('7:10 PM')
    expect(store.settings.value.windDownMinutes).toBe(20)
  })

  it('keeps a bad time in the field and will not save it', async () => {
    await open()
    await edit('night')
    const input = wrapper!.get('input[type="time"]')
    // happy-dom empties a time outside min and max; browsers keep it.
    for (const limit of ['min', 'max']) input.element.removeAttribute(limit)
    await input.setValue('14:00')
    await input.trigger('blur')
    expect((input.element as HTMLInputElement).value).toBe('14:00')
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(text()).toContain('Choose a bedtime from 3:00 PM to 11:59 PM.')
    expect(button('Save changes')!.attributes('disabled')).toBeDefined()
    expect(store.settings.value.schedule[0].bedtime).toBe('19:30')
  })

  it('asks before leaving with changes, and Discard changes nothing', async () => {
    await open()
    await edit('night')
    await wrapper!.get('input[type="time"]').setValue('20:00')
    await wrapper!.get('[data-section="sound"]').trigger('click')
    await flushPromises()
    expect(text()).toContain('Save your changes?')
    expect(wrapper!.emitted('update:section')).toBeUndefined()
    await click('Discard changes')
    expect(wrapper!.emitted('update:section')).toEqual([['sound']])
    expect(store.settings.value.schedule[0].bedtime).toBe('19:30')
  })

  it('keeps lengths and brightness the choices don’t list', async () => {
    store.updateWindDownMinutes(45)
    store.updateAwakeHoldMinutes(240)
    store.updateBrightness('night', 33)
    await open()
    await edit('bedtime')
    expect(text()).toContain('45 min · Current')
    await edit('awake')
    expect(text()).toContain('4 hours · Current')
    await wrapper!.get('input[type="time"]').setValue('07:30')
    await click('Save changes')
    expect(stored()).toMatchObject({ windDownMinutes: 45, awakeHoldMinutes: 240, brightness: { night: 33 } })
  })

  it('edits one night of a custom week', async () => {
    await open()
    await click('Custom')
    expect(button('Save changes')).toBeUndefined()
    await edit('night')
    await wrapper!.get('input[type="time"]').setValue('20:30')
    await edit('awake')
    await wrapper!.get('input[type="time"]').setValue('08:30')
    expect(text()).toContain('Unsaved changes · Friday night')
    await click('Save changes')
    const { schedule } = stored()
    expect(schedule[5]).toEqual({ bedtime: '20:30', okayTime: '07:00' })
    expect(schedule[6]).toEqual({ bedtime: '19:30', okayTime: '08:30' })
  })

  it('warns before a pattern replaces other nights', async () => {
    store.updateDaySchedule(3, { bedtime: '18:00' })
    await open()
    await click('Same every day')
    expect(text()).toContain('This replaces different night times.')
    expect(store.settings.value.schedule[3].bedtime).toBe('18:00')
  })

  it('says when changes could not be stored, and retries without setting them again', async () => {
    await open()
    await edit('night')
    await wrapper!.get('input[type="time"]').setValue('20:00')
    persistFails = true
    await click('Save changes')
    expect(text()).toContain('Applied now, but this device could not save them.')
    expect(text()).not.toContain('Saved.')
    persistFails = false
    const sets = wrapper!.emitted('update-day')!.length
    await click('Retry save')
    expect(wrapper!.emitted('update-day')!.length).toBe(sets)
    expect(text()).toContain('Saved.')
  })

  it('will not save over a newer version’s settings', async () => {
    await open({ newerSettingsStored: true })
    await edit('night')
    await wrapper!.get('input[type="time"]').setValue('20:00')
    expect(button('Save changes')!.attributes('disabled')).toBeDefined()
    expect(button('Reload RiseLight')).toBeDefined()
  })

  it('takes in other changes, and asks about ones that clash', async () => {
    await open()
    await edit('night')
    await wrapper!.get('input[type="time"]').setValue('20:00')
    store.updateAwakeHoldMinutes(30)
    await flushPromises()
    expect(text()).toContain('until 7:30 AM')
    expect(text()).not.toContain('Times changed in another tab.')
    store.updateDaySchedule(5, { bedtime: '18:00' })
    await flushPromises()
    expect(text()).toContain('Times changed in another tab.')
    expect(button('Save changes')!.attributes('disabled')).toBeDefined()
    await click('Use saved times')
    expect(button('Save changes')!.attributes('disabled')).toBeUndefined()
    await click('Save changes')
    expect(stored().schedule[5].bedtime).toBe('18:00')
    expect(stored().schedule[1].bedtime).toBe('20:00')
  })

  it('drops the draft when Settings closes', async () => {
    await open()
    await edit('night')
    await wrapper!.get('input[type="time"]').setValue('20:00')
    await wrapper!.setProps({ isOpen: false })
    await wrapper!.setProps({ isOpen: true })
    expect(text()).toContain('7:30 PM')
    expect(text()).not.toContain('Unsaved')
    expect(persisted).toBe(0)
  })

  it('applies appearance at once, with one step of Undo', async () => {
    await open({ 'onUpdate-brightness': store.updateBrightness, 'onUpdate-color': store.updateColor, 'onUpdate-picture': store.updatePicture })
    await wrapper!.get('[data-testid="appearance-link"]').trigger('click')
    const slider = wrapper!.get('input[type="range"]')
    await slider.setValue('0')
    await slider.setValue('100')
    await click('Undo appearance change')
    expect(store.settings.value.brightness.night).toBe(20)
    const hex = wrapper!.get('input[type="text"]')
    await hex.setValue('#12')
    expect(text()).toContain('Use a color like #ffe6c7.')
    expect(store.settings.value.colors.night).toBe('#ffe6c7')
    expect(wrapper!.emitted('preview-mode')).toBeUndefined()
  })
})

describe('what the screen says', () => {
  const bed = async (time: string) => {
    await edit('night')
    const input = wrapper!.get('input[type="time"]')
    for (const limit of ['min', 'max']) input.element.removeAttribute(limit)
    await input.setValue(time)
  }

  it('after saving a time that changes tonight', async () => {
    await open({ currentTime: new Date(2027, 0, 1, 18) })
    await bed('20:15')
    await click('Save changes')
    expect(text()).toContain('Saved. Applies tonight.')
  })

  it('with automatic nights off, also when turning them off', async () => {
    await open()
    await wrapper!.get('input[role="switch"]').setValue(false)
    await click('Save changes')
    expect(text()).toContain('Saved. Automatic nights are off.')
  })

  it.each([['18:00', 'Saved. Applies tonight.'], ['21:00', 'Saved. Tonight stays the same.']])('the same after Retry save, at %s', async (time, said) => {
    persistFails = true
    await open({ currentTime: new Date(2027, 0, 1, Number(time.slice(0, 2))) })
    await bed('20:15')
    await click('Save changes')
    expect(text()).toContain('could not save them')
    persistFails = false
    await click('Retry save')
    expect(text()).toContain(said)
  })

  it('names what keeps Save off, with another picture open, and marks its card', async () => {
    await open()
    await bed('14:00')
    await edit('awake')
    expect(text()).toContain('Check Bedtime to save.')
    expect(wrapper!.get('button[data-stage="night"]').text()).toContain('Check this time')
    expect(wrapper!.get('button[data-stage="night"]').attributes('aria-label')).toContain('check this time')
  })

  it('does not take the second tap of a double tap on Save as Done or Undo', async () => {
    await open()
    await bed('20:15')
    await click('Save changes')
    await button('Done')!.trigger('click', { detail: 2 })
    await button('Undo')!.trigger('click', { detail: 2 })
    expect(wrapper!.emitted('close')).toBeUndefined()
    expect(stored().schedule[0].bedtime).toBe('20:15')
    await new Promise(resolve => setTimeout(resolve, 550))
    await button('Done')!.trigger('click', { detail: 1 })
    expect(wrapper!.emitted('close')).toHaveLength(1)
  })

  it('remembers changes dropped without asking, and no others', async () => {
    await open()
    await bed('20:15')
    await click('Cancel')
    await wrapper!.setProps({ isOpen: false })
    expect(takeUnsaved()).toBe(false)
    await wrapper!.setProps({ isOpen: true })
    await flushPromises()
    await bed('20:15')
    await wrapper!.setProps({ isOpen: false })
    expect(takeUnsaved()).toBe(true)
    expect(takeUnsaved()).toBe(false)
  })

  it('remembers them when the page is left', async () => {
    await open()
    await bed('20:15')
    window.dispatchEvent(new Event('pagehide'))
    expect(takeUnsaved()).toBe(true)
  })
})

describe('the line before saving and the status after it', () => {
  // Seeded, so that a failure comes back.
  let seed = 20270102
  const below = (count: number): number => {
    seed = (seed * 48271) % 2147483647
    return seed % count
  }
  const pick = <T,>(values: readonly T[]): T => values[below(values.length)]!
  const hm = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`

  it('agree on whether tonight changes', async () => {
    let later = 0
    let tonight = 0
    for (let run = 0; run < 250; run++) {
      const settings = reactive(createDefaultSettings())
      settings.schedule = settings.schedule.map(() => ({ bedtime: hm(900 + below(540)), okayTime: hm(240 + below(541)) }))
      settings.windDownMinutes = pick([0, 20, 60])
      const now = new Date(2027, 0, 1 + below(7), below(24), below(60))
      const override: Override | null = below(5) ? null : pick<Override>([
        { kind: 'on', start: +now - 3e6 }, { kind: 'nap', start: +now - 1e6, minutes: 60 }, { kind: 'off', start: +now - 1e6, fromPhase: resolvePhase(now, settings, null).state }
      ])
      const plan = useScheduleDraft({
        isOpen: () => true, settings: () => settings, now: () => now, override: () => override, saveFailed: () => false,
        commits: {
          updateDay: (day, patch) => { Object.assign(settings.schedule[day]!, patch) }, updateWindDown: minutes => { settings.windDownMinutes = minutes },
          updateWake: minutes => { settings.wakeDuration = minutes }, updateHold: minutes => { settings.awakeHoldMinutes = minutes },
          updateAuto: enabled => { settings.autoSchedule = enabled }, persist: () => true
        }
      })
      plan.pickPreset('custom')
      plan.day = below(7)
      if (below(4)) plan.setTime('bedtime', hm(900 + below(540)))
      if (!below(3)) plan.setTime('okayTime', hm(240 + below(541)))
      if (!below(5)) plan.set('awakeHoldMinutes', pick([30, 60, 120]))
      if (!plan.dirty) continue
      const line = plan.impact
      await plan.save()
      expect(line.includes('Tonight stays the same'), `run ${run} at ${now.toString()}: ${line} / ${plan.status}`).toBe(plan.status === 'saved-later')
      if (plan.status === 'saved-later') later++
      else tonight++
    }
    // Both kinds came up often enough to mean something.
    expect(Math.min(later, tonight)).toBeGreaterThan(25)
  }, 120_000)
})

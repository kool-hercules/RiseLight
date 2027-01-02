import { computed, nextTick, reactive, ref, watch } from 'vue'
import type { DaySchedule, LightMode, Settings } from '../types'
import type { Override } from '../utils/routine'
import {
  DAY_NAMES, FIELD_NAMES, appliesFrom, changedPaths, checkLine, convertSchedule, copyNight, dayPath, draftOf, firstNight, groupOf, impactLine, isValidTime,
  lengthProblem, nightsOf, savedEffect, setAt, setNightTime, tonightOf, valueAt,
  type Draft, type DraftPath, type FirstNight, type Group
} from '../utils/scheduleEditor'
import { detectSchedulePreset, type SchedulePreset } from '../utils/settings'
import { noteUnsaved } from '../utils/unsavedNote'
import type { Typed } from '../components/NightPlanEditor.vue'

export interface DraftCommits {
  updateDay: (day: number, patch: Partial<DaySchedule>) => void
  updateWindDown: (minutes: number) => void
  updateWake: (minutes: number) => void
  updateHold: (minutes: number) => void
  updateAuto: (enabled: boolean) => void
  /** Writes the settings. False: they are in use, but this device didn't store them. */
  persist: () => boolean
}

type Value = string | number | boolean
/** What to say once the settings are stored. */
type Stored = 'saved-off' | 'saved-tonight' | 'saved-later' | 'undone'
type Status = Stored | 'unsaved' | 'undo-refused' | null

const clone = (draft: Draft): Draft => JSON.parse(JSON.stringify(draft)) as Draft

// The schedule screen's unsaved changes, and where in the screen the parent is.
// It lives as long as Settings is open. Nothing reaches the settings before
// save(), and nothing is kept once Settings closes.
export const useScheduleDraft = (options: {
  isOpen: () => boolean
  settings: () => Settings
  now: () => Date
  override: () => Override | null
  saveFailed: () => boolean
  commits: DraftCommits
}) => {
  const { commits } = options
  const saved = (): Draft => draftOf(options.settings())

  const baseline = ref<Draft>(saved())
  const draft = ref<Draft>(saved())
  const typed = reactive<Record<string, string | undefined>>({})
  const preset = ref<SchedulePreset>('same')
  const group = ref<Group>('weekday')
  const day = ref(0)
  const selected = ref<LightMode | null>(null)
  const page = ref<'schedule' | 'appearance'>('schedule')
  const conflicts = ref<DraftPath[]>([])
  const replaced = ref(false)
  const status = ref<Status>(null)
  /** Of the last save that left tonight as it was. */
  const seenFrom = ref<FirstNight | null>(null)
  const undoable = ref<{ path: DraftPath; from: Value; to: Value }[]>([])

  const merged = (values: Draft): Settings => ({ ...options.settings(), ...values })
  const tonight = computed(() => tonightOf(options.now(), options.settings()))
  const nights = computed(() => nightsOf(preset.value, group.value, day.value))
  const scopeKey = computed(() => preset.value === 'custom' ? `day${day.value}` : preset.value === 'split' ? group.value : 'same')
  const scopeTitle = computed(() => preset.value === 'same' ? 'Every night'
    : preset.value === 'split' ? (group.value === 'weekday' ? 'Weekday nights' : 'Weekend nights')
      : `${DAY_NAMES[day.value]} night`)
  /** What is typed for the shown nights and isn't a usable value. */
  const fields = computed<Typed>(() => ({
    bedtime: typed[`${scopeKey.value}.bedtime`], okayTime: typed[`${scopeKey.value}.okayTime`], wake: typed.wake
  }))
  const invalid = computed(() => Object.values(typed).some(text => text !== undefined))
  /** Why Save can't be used. The values may be on nights that aren't shown. */
  const blocked = computed(() => {
    if (conflicts.value.length) return 'Times changed in another tab. Choose which to keep.'
    return checkLine(Object.keys(typed).filter(key => typed[key] !== undefined).map(key => {
      if (key === 'wake') return FIELD_NAMES.wake
      const [scope, field] = key.split('.') as [string, keyof DaySchedule]
      const where = scope === 'same' ? '' : scope.startsWith('day') ? ` on ${DAY_NAMES[Number(scope.slice(3))]} night` : ` on ${scope} nights`
      return `${FIELD_NAMES[field]}${where}`
    }))
  })
  const changed = computed(() => changedPaths(baseline.value, draft.value))
  const dirty = computed(() => invalid.value || changed.value.length > 0)
  const footerScope = computed(() => {
    const outside = changed.value.some(path => {
      const at = dayPath(path)
      return at !== null && !nights.value.includes(at.field === 'bedtime' ? at.day : (at.day + 6) % 7)
    })
    if (outside || !changed.value.length) return ''
    return preset.value === 'split' ? (group.value === 'weekday' ? 'Weekday times' : 'Weekend times') : scopeTitle.value
  })
  const impact = computed(() => impactLine({
    now: options.now(), saved: options.settings(), next: merged(draft.value), override: options.override()
  }))

  const clearTyped = (): void => { for (const key of Object.keys(typed)) delete typed[key] }
  const cancel = (): void => {
    baseline.value = saved()
    draft.value = saved()
    preset.value = detectSchedulePreset(draft.value.schedule)
    clearTyped()
    conflicts.value = []
    replaced.value = false
    selected.value = null
  }

  let stored: Stored = 'saved-later'
  /** Settings was opened: start from what is stored, at the night that is running or next. */
  const reset = (): void => {
    cancel()
    page.value = 'schedule'
    day.value = tonight.value.getDay()
    group.value = groupOf(day.value)
    status.value = null
    undoable.value = []
  }
  reset()
  watch(options.isOpen, open => {
    if (open) return reset()
    // Closed with changes still unsaved: not by choice, which asks first.
    if (dirty.value) noteUnsaved()
    cancel()
  }, { flush: 'sync' })

  const edit = (): void => { if (status.value !== 'unsaved') status.value = null }

  const pickPreset = (next: SchedulePreset): void => {
    const before = draft.value.schedule
    const after = convertSchedule(before, next)
    if (changedPaths(draft.value, { ...draft.value, schedule: after }).length) replaced.value = true
    draft.value.schedule = after
    preset.value = next
    // Typed text belonged to fields that are gone.
    for (const key of Object.keys(typed)) if (key !== 'wake') delete typed[key]
    edit()
  }
  watch(() => changed.value.some(path => path.startsWith('schedule.')), some => { if (!some) replaced.value = false })

  const setTime = (field: keyof DaySchedule, text: string): void => {
    const key = `${scopeKey.value}.${field}`
    if (isValidTime(field, text)) {
      delete typed[key]
      setNightTime(draft.value, nights.value, field, text)
    } else typed[key] = text
    edit()
  }
  const setWake = (minutes: number): void => {
    delete typed.wake
    draft.value.wakeDuration = minutes
    edit()
  }
  const setWakeText = (text: string): void => {
    if (lengthProblem(text)) typed.wake = text
    else setWake(Number(text))
    edit()
  }
  const set = (path: 'windDownMinutes' | 'awakeHoldMinutes' | 'autoSchedule', value: number | boolean): void => {
    setAt(draft.value, path, value)
    edit()
  }
  const copy = (targets: number[]): void => {
    copyNight(draft.value, day.value, targets)
    edit()
  }

  const commit = (values: Draft, paths: readonly DraftPath[]): void => {
    // All in one go, so that the light never shows a half-changed plan.
    for (const path of paths) {
      const at = dayPath(path)
      const value = valueAt(values, path)
      if (at) commits.updateDay(at.day, { [at.field]: value as string })
      else if (path === 'windDownMinutes') commits.updateWindDown(value as number)
      else if (path === 'wakeDuration') commits.updateWake(value as number)
      else if (path === 'awakeHoldMinutes') commits.updateHold(value as number)
      else commits.updateAuto(value as boolean)
    }
  }
  /** After the watchers have seen the change. */
  const write = async (): Promise<boolean> => {
    await nextTick()
    return commits.persist()
  }

  /** True once the changes are stored. */
  const save = async (): Promise<boolean> => {
    if (invalid.value || conflicts.value.length) return false
    const values = clone(draft.value)
    const paths = [...changed.value]
    if (!paths.length) return true
    stored = `saved-${savedEffect({ now: options.now(), saved: options.settings(), next: merged(values), override: options.override() })}`
    const steps = paths.map(path => ({ path, from: valueAt(baseline.value, path), to: valueAt(values, path) }))
    seenFrom.value = firstNight(options.now(), options.settings(), merged(values), paths)
    commit(values, paths)
    baseline.value = saved()
    draft.value = saved()
    replaced.value = false
    undoable.value = steps
    const ok = await write()
    status.value = ok ? stored : 'unsaved'
    return ok
  }

  const undo = async (): Promise<void> => {
    const steps = undoable.value
    const current = saved()
    if (steps.some(step => valueAt(current, step.path) !== step.to)) {
      undoable.value = []
      status.value = 'undo-refused'
      return
    }
    const values = clone(current)
    for (const step of steps) setAt(values, step.path, step.from)
    commit(values, steps.map(step => step.path))
    undoable.value = []
    baseline.value = saved()
    draft.value = saved()
    preset.value = detectSchedulePreset(draft.value.schedule)
    stored = 'undone'
    status.value = await write() ? stored : 'unsaved'
  }

  const retry = (): void => { if (commits.persist()) status.value = stored }
  // The settings are retried on their own as well.
  watch(options.saveFailed, failed => { if (!failed && status.value === 'unsaved') status.value = stored })

  // Saved elsewhere, such as in another tab, while this is open.
  watch(() => JSON.stringify(saved()), () => {
    if (!options.isOpen()) return
    const next = saved()
    const theirs = changedPaths(baseline.value, next)
    if (!theirs.length) return
    const ours = changed.value
    for (const path of theirs) {
      if (!ours.includes(path)) setAt(draft.value, path, valueAt(next, path))
      else if (valueAt(draft.value, path) !== valueAt(next, path) && !conflicts.value.includes(path)) conflicts.value.push(path)
    }
    baseline.value = next
    const detected = detectSchedulePreset(draft.value.schedule)
    if (detected === 'custom' || (detected === 'split' && preset.value === 'same')) preset.value = detected
  })
  const useSaved = (): void => {
    for (const path of conflicts.value) setAt(draft.value, path, valueAt(baseline.value, path))
    conflicts.value = []
    const detected = detectSchedulePreset(draft.value.schedule)
    if (detected === 'custom' || (detected === 'split' && preset.value === 'same')) preset.value = detected
  }
  const keepMine = (): void => { conflicts.value = [] }

  return reactive({
    baseline, draft, typed, preset, group, day, selected, page, conflicts, replaced, status,
    tonight, nights, scopeTitle, fields, invalid, blocked, changed, dirty, footerScope, impact,
    savedFrom: computed(() => status.value === 'saved-later' && seenFrom.value ? appliesFrom(options.now(), seenFrom.value) : ''),
    canUndo: computed(() => undoable.value.length > 0),
    reset, cancel, pickPreset, setTime, setWake, setWakeText, set, copy, save, undo, retry, useSaved, keepMine
  })
}

export type ScheduleDraft = ReturnType<typeof useScheduleDraft>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { Settings } from '../types'
import type { ScheduleDraft } from '../composables/useScheduleDraft'
import { resolvePhase, type Override } from '../utils/routine'
import { DAY_NAMES, WEEK, changedNights, morningAfter, nextDay, nightPair } from '../utils/scheduleEditor'
import { formatHm } from '../utils/settingsSections'
import type { SchedulePreset } from '../utils/settings'
import { MODE_PRESENTATION } from '../utils/modes'
import NightPlanEditor from './NightPlanEditor.vue'

// The plan as a whole night of pictures. Everything here changes the draft; the
// buttons that save it are below the page.

const props = defineProps<{ settings: Settings; plan: ScheduleDraft; now: Date; override: Override | null }>()
const emit = defineEmits<{ appearance: [] }>()

const presets: { key: SchedulePreset; label: string }[] = [
  { key: 'same', label: 'Same every day' },
  { key: 'split', label: 'Weekdays & weekends' },
  { key: 'custom', label: 'Custom' }
]
const groups = [
  { key: 'weekday', label: 'Weekdays · Sun–Thu nights', short: 'Sun–Thu' },
  { key: 'weekend', label: 'Weekend · Fri–Sat nights', short: 'Fri–Sat' }
] as const

/** One Tab stop for a set of choices; the arrows, Home and End pick within it. */
const roving = <T,>(values: readonly T[], current: T, pick: (value: T) => void) => (event: KeyboardEvent): void => {
  const at = values.indexOf(current)
  const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: values.length - 1 }[event.key]
  if (to === undefined) return
  event.preventDefault()
  const next = (to + values.length) % values.length
  pick(values[next])
  const row = event.currentTarget as HTMLElement
  void nextTick(() => row.querySelectorAll('button')[next]?.focus())
}
const onPresetKey = (event: KeyboardEvent) => roving(presets.map(item => item.key), props.plan.preset, value => props.plan.pickPreset(value))(event)
const onGroupKey = (event: KeyboardEvent) => roving(groups.map(item => item.key), props.plan.group, value => { props.plan.group = value })(event)
const onDayKey = (event: KeyboardEvent) => roving(WEEK, props.plan.day, value => { props.plan.day = value })(event)

const tonight = computed(() => props.plan.tonight)
const hasTonight = computed(() => props.plan.nights.includes(tonight.value.getDay()))
/** The night on show: tonight if it is one of them, otherwise the next one that is. */
const evening = computed(() => [0, 1, 2, 3, 4, 5, 6]
  .map(days => nextDay(tonight.value, days))
  .find(date => props.plan.nights.includes(date.getDay()))!)
const night = computed(() => nightPair(props.plan.draft.schedule, evening.value.getDay()))
const nextBedtime = computed(() => props.plan.draft.schedule[morningAfter(evening.value.getDay())].bedtime)

const date = (day: Date): string => day.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })
const pairName = (day: number): string => `${DAY_NAMES[day]} → ${DAY_NAMES[morningAfter(day)]}`
const scopeLine = computed(() => {
  if (props.plan.preset === 'same') return `Tonight · ${date(tonight.value)} → ${date(nextDay(tonight.value))}`
  if (props.plan.preset === 'custom') return pairName(props.plan.day)
  return props.plan.group === 'weekday' ? `${pairName(0)} through ${pairName(4)}` : `${pairName(5)} · ${pairName(6)}`
})
const mornings = computed(() => {
  if (props.plan.preset === 'same') return 'Every morning'
  if (props.plan.preset === 'custom') return `${DAY_NAMES[morningAfter(props.plan.day)]} morning`
  return props.plan.group === 'weekday' ? 'Monday to Friday mornings' : 'Saturday & Sunday mornings'
})

const live = computed(() => resolvePhase(props.now, props.settings, props.override))
const liveNext = computed(() => resolvePhase(props.now, { ...props.settings, ...props.plan.draft }, props.override))
/** "Now" belongs to the night that holds this moment, and only while it would stay so. */
const current = computed(() => {
  const { state, okayAt } = live.value
  if (state === 'inactive' || !hasTonight.value || liveNext.value.state !== state) return null
  const morning = nextDay(tonight.value)
  return okayAt !== null && new Date(okayAt).toDateString() !== morning.toDateString() ? null : state
})
/** On, but in a night these cards aren't dated for, such as the morning after. */
const elsewhere = computed(() => {
  const { state, okayAt } = live.value
  if (state === 'inactive' || okayAt === null) return null
  return new Date(okayAt).toDateString() === nextDay(tonight.value).toDateString() ? null : MODE_PRESENTATION[state].label
})

const lengthsChanged = computed(() => props.plan.changed.some(path => path === 'windDownMinutes' || path === 'wakeDuration' || path === 'awakeHoldMinutes'))
const replacedNights = computed(() => props.plan.replaced ? changedNights(props.plan.baseline.schedule, props.plan.draft.schedule) : [])

const picture = computed(() => !props.settings.sceneEnabled ? 'Picture off' : props.settings.sceneStyle === 'lines' ? 'Line drawing' : 'Bunny')

// Said aloud once the changing stops, not at every step of a slider.
const said = ref('')
let saying: ReturnType<typeof setTimeout> | null = null
watch(() => props.plan.impact, line => {
  if (saying) clearTimeout(saying)
  saying = setTimeout(() => { said.value = line }, 300)
})
onBeforeUnmount(() => { if (saying) clearTimeout(saying) })

// A change from another tab may be below what is in view.
const conflict = ref<HTMLElement | null>(null)
watch(() => props.plan.conflicts.length, async count => {
  if (!count) return
  await nextTick()
  conflict.value?.scrollIntoView?.({ block: 'nearest' })
})

// Copying one night onto others.
const copying = ref(false)
const targets = ref<number[]>([])
const copied = ref('')
const copyButton = ref<HTMLButtonElement | null>(null)
watch(() => [props.plan.preset, props.plan.day], () => { copying.value = false; targets.value = []; copied.value = '' })
const closeCopy = async (): Promise<void> => {
  copying.value = false
  targets.value = []
  await nextTick()
  copyButton.value?.focus()
}
const copy = async (): Promise<void> => {
  const names = WEEK.filter(day => targets.value.includes(day)).map(day => DAY_NAMES[day])
  props.plan.copy(targets.value)
  copied.value = `Copied to ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]} night${names.length > 1 ? 's' : ''}. Save to apply.`
  await closeCopy()
}
watch(() => props.plan.dirty, dirty => { if (!dirty) copied.value = '' })
</script>

<template>
  <div class="schedule">
    <div class="schedule__bar">
      <label class="schedule__auto">
        <span>
          <span class="schedule__auto-name">Run automatically</span>
          <span class="schedule__small">{{ plan.draft.autoSchedule ? 'Follow this plan each night.' : 'Tap Start now each night.' }}</span>
        </span>
        <input type="checkbox" role="switch" class="schedule__switch" aria-label="Run automatically" :checked="plan.draft.autoSchedule" @change="plan.set('autoSchedule', ($event.target as HTMLInputElement).checked)">
      </label>
      <div class="schedule__choices schedule__patterns" role="radiogroup" aria-label="Schedule pattern" @keydown="onPresetKey">
        <button v-for="option in presets" :key="option.key" type="button" role="radio" class="schedule__choice" :aria-checked="plan.preset === option.key" :tabindex="plan.preset === option.key ? 0 : -1" @click="plan.pickPreset(option.key)">{{ option.label }}</button>
      </div>
    </div>

    <!-- The nights switch sits by the heading it changes, apart from the patterns. -->
    <div class="schedule__heading">
      <h3>{{ plan.scopeTitle }}</h3>
      <div v-if="plan.preset === 'split'" class="schedule__nights" role="radiogroup" aria-label="Which nights" @keydown="onGroupKey">
        <button v-for="option in groups" :key="option.key" type="button" role="radio" class="schedule__night" :aria-label="option.label" :aria-checked="plan.group === option.key" :tabindex="plan.group === option.key ? 0 : -1" @click="plan.group = option.key">{{ option.short }}</button>
      </div>
      <div v-else-if="plan.preset === 'custom'" class="schedule__nights" role="tablist" aria-label="Night" @keydown="onDayKey">
        <button v-for="day in WEEK" :key="day" type="button" role="tab" class="schedule__night" :aria-selected="plan.day === day" :aria-label="`${DAY_NAMES[day]} night`" :tabindex="plan.day === day ? 0 : -1" @click="plan.day = day">{{ DAY_NAMES[day].slice(0, 3) }}</button>
      </div>
      <p>{{ scopeLine }}</p>
    </div>
    <p v-if="elsewhere" class="schedule__small">Now: {{ elsewhere }}</p>

    <NightPlanEditor
      :bedtime="night.bedtime"
      :okay-time="night.okayTime"
      :next-bedtime="nextBedtime"
      :wind-down="plan.draft.windDownMinutes"
      :wake="plan.draft.wakeDuration"
      :hold="plan.draft.awakeHoldMinutes"
      :auto="plan.draft.autoSchedule"
      :evening="evening"
      :typed="plan.fields"
      :selected="plan.selected"
      :current="current"
      :mornings="mornings"
      @select="stage => { plan.selected = stage }"
      @time="plan.setTime"
      @wake-text="plan.setWakeText"
      @wake="plan.setWake"
      @wind="minutes => plan.set('windDownMinutes', minutes)"
      @hold="minutes => plan.set('awakeHoldMinutes', minutes)"
    />

    <template v-if="plan.preset === 'custom'">
      <div v-if="copying" class="schedule__copy" role="group" aria-labelledby="copy-title">
        <h4 id="copy-title">Copy {{ DAY_NAMES[plan.day] }} night to</h4>
        <div class="schedule__targets">
          <label v-for="day in WEEK.filter(day => day !== plan.day)" :key="day"><input v-model="targets" type="checkbox" :value="day">{{ DAY_NAMES[day] }} night</label>
        </div>
        <div class="schedule__copy-actions">
          <button type="button" class="schedule__choice" @click="closeCopy">Cancel</button>
          <button type="button" class="schedule__choice" :disabled="!targets.length" @click="copy">Copy to selected nights</button>
        </div>
      </div>
      <p v-if="copied" class="schedule__small" role="status">{{ copied }}</p>
    </template>

    <div v-if="replacedNights.length" class="schedule__replaced">
      <p>This replaces different night times.</p>
      <details>
        <summary>See changed nights</summary>
        <ul>
          <li v-for="item in replacedNights" :key="item.night">{{ pairName(item.night) }}: bedtime {{ formatHm(item.from.bedtime) }} → {{ formatHm(item.to.bedtime) }}, get up {{ formatHm(item.from.okayTime) }} → {{ formatHm(item.to.okayTime) }}</li>
        </ul>
      </details>
    </div>

    <div v-if="plan.conflicts.length" ref="conflict" class="schedule__replaced" role="alert">
      <p>Times changed in another tab.</p>
      <div class="schedule__copy-actions">
        <button type="button" class="schedule__choice" @click="plan.useSaved()">Use saved times</button>
        <button type="button" class="schedule__choice" @click="plan.keepMine()">Keep my changes</button>
      </div>
    </div>

    <div class="schedule__after">
    <button v-if="plan.preset === 'custom' && !copying" ref="copyButton" type="button" class="schedule__text" @click="copying = true">Copy this night…</button>
    <div class="schedule__impact">
      <p>{{ plan.impact }}</p>
      <p v-if="plan.preset === 'custom' && lengthsChanged">Length changes apply every night.</p>
    </div>
    <button type="button" class="schedule__appearance" data-testid="appearance-link" @click="emit('appearance')">
      <span>Picture, colors &amp; brightness</span>
      <span class="schedule__small">{{ picture }} · Four stage settings</span>
      <span class="schedule__chevron" aria-hidden="true">›</span>
    </button>
    </div>
    <p class="sr-only" role="status">{{ said }}</p>
  </div>
</template>

<style scoped>
.schedule { display: flex; flex-direction: column; gap: 0.5rem; }
.schedule__bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.schedule__auto { display: flex; align-items: center; justify-content: space-between; gap: 1rem; width: 100%; cursor: pointer; }
.schedule__auto-name { display: block; font-weight: 600; }
.schedule__small { display: block; font-size: 0.8125rem; color: #b9bfcb; }
.schedule__switch { appearance: none; position: relative; flex: none; width: 58px; height: 48px; cursor: pointer; }
.schedule__switch::before { content: ''; position: absolute; inset: 8px 0; border-radius: 16px; background: #293241; border: 1px solid #404957; }
.schedule__switch::after { content: ''; position: absolute; top: 12px; left: 4px; width: 24px; height: 24px; border-radius: 50%; background: #e6e9df; }
.schedule__switch:checked::before { background: #476451; border-color: #92b19d; }
.schedule__switch:checked::after { left: 30px; }
.schedule__choices { display: flex; flex-wrap: wrap; gap: 0.5rem; min-width: 0; }
.schedule__choice { min-height: 48px; min-width: 44px; padding: 0.25rem 0.875rem; font-size: 0.875rem; background: #1b2432; border: 1px solid #404957; border-radius: 12px; }
.schedule__choice[aria-checked='true'], .schedule__choice[aria-selected='true'] { background: #37322e; border-color: #baa083; color: #ffe6c7; }
.schedule__choice:disabled { opacity: 0.5; }
/* One track with the choice filled in: not another row of patterns. */
.schedule__nights { display: flex; flex-wrap: wrap; min-width: 0; background: #05070d; border: 1px solid #404957; border-radius: 24px; }
.schedule__night { min-height: 44px; min-width: 44px; padding: 0 0.75rem; font-size: 0.875rem; color: #b9bfcb; border-radius: 22px; }
.schedule__night[aria-checked='true'], .schedule__night[aria-selected='true'] { color: #fff; font-weight: 600; background: #3d4a60; }
.schedule__heading { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 1rem; }
.schedule__heading h3 { font-size: 1.375rem; line-height: 1.3; font-weight: 700; font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif; }
.schedule__heading p { margin-left: auto; font-size: 0.875rem; color: #b9bfcb; }
.schedule__text { align-self: flex-start; min-height: 48px; padding: 0 0.25rem; color: #ffe6c7; text-decoration: underline; text-underline-offset: 4px; }
.schedule__copy, .schedule__replaced { padding: 0.75rem; background: #151f2d; border: 1px solid #404957; border-radius: 14px; }
.schedule__copy { container-type: inline-size; }
.schedule__targets { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
@container (max-width: 16rem) { .schedule__targets { grid-template-columns: minmax(0, 1fr); } }
@container (min-width: 36rem) { .schedule__targets { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
.schedule__targets label { display: flex; align-items: center; gap: 0.5rem; min-height: 44px; }
.schedule__targets input { width: 1.25rem; height: 1.25rem; accent-color: #d8b898; }
.schedule__copy-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.5rem; }
.schedule__replaced summary { min-height: 44px; display: flex; align-items: center; cursor: pointer; }
.schedule__replaced li { font-size: 0.875rem; }
.schedule__impact { padding: 0.625rem 0.875rem; font-size: 0.875rem; color: #d3dfd5; background: #17251f; border: 1px solid #385345; border-radius: 12px; }
.schedule__appearance { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: 0 0.75rem; min-height: 48px; padding: 0.375rem min(2rem, 28px) 0.375rem min(0.875rem, 14px); text-align: left; border: 1px solid #404957; border-radius: 12px; }
.schedule__chevron { position: absolute; right: min(0.875rem, 12px); }
.schedule__after { display: flex; flex-direction: column; gap: 0.5rem; }
.schedule :is(button, input, summary):focus-visible { outline: 3px solid #c5a783; outline-offset: 3px; }

/* A phone: the three patterns on one line, and the words below a size smaller. */
@media (max-width: 767px) {
  .schedule__patterns { width: 100%; }
  .schedule__patterns .schedule__choice { flex: 1 1 5.5rem; padding-inline: 0.375rem; font-size: 0.8125rem; line-height: 1.25; }
  .schedule__impact { padding: 0.5rem 0.75rem; font-size: 0.75rem; }
}

/* A laptop: the switch shares the patterns' line and the last row is one line, editor open or not, so nothing moves and it all stays in view. */
@media (min-height: 560px) and (min-width: 1280px) {
  .schedule__auto { width: auto; margin-right: auto; }
  /* With very large text the words take a line of their own rather than a sliver. */
  .schedule__after { flex-direction: row; flex-wrap: wrap; align-items: stretch; }
  .schedule__impact { flex: 1 1 12rem; min-width: 0; }
  .schedule__appearance { flex: 0 1 22rem; }
}
@media (min-width: 1280px) and (min-height: 560px) and (max-height: 860px) {
  .schedule { gap: 0.375rem; }
}
</style>

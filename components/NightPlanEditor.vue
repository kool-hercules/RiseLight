<script lang="ts">
export interface Typed { bedtime?: string; okayTime?: string; wake?: string }
</script>
<script setup lang="ts">
import { computed, nextTick, reactive, ref, useId, watch } from 'vue'
import type { LightMode } from '../types'
import { BEDROOM_ART, BEDROOM_SIZES } from '../utils/bedroomArt'
import { MODE_PRESENTATION } from '../utils/modes'
import { atTime, lengthProblem, minutesLabel, nextDay, timeProblem } from '../utils/scheduleEditor'
import { OKAY_TIME_EARLIEST, OKAY_TIME_LATEST } from '../utils/settings'
import { stagesOf } from '../utils/stages'
import { formatClockTime } from '../utils/time'

// One night as its four pictures. A picture is a button that opens its times
// below: the same in Settings and on the first visit. It changes nothing itself.

const props = defineProps<{
  bedtime: string
  okayTime: string
  /** The next evening's bedtime: a long morning ends when its story time begins. */
  nextBedtime: string
  windDown: number
  wake: number
  hold: number
  auto: boolean
  /** The evening this night starts on. */
  evening: Date
  /** What is in a field while it isn't a usable value. */
  typed: Typed
  selected: LightMode | null
  current?: LightMode | null
  /** Which mornings the get-up time is for. */
  mornings: string
}>()

const emit = defineEmits<{
  select: [stage: LightMode | null]
  time: [field: 'bedtime' | 'okayTime', text: string]
  'wake-text': [text: string]
  wind: [minutes: number]
  wake: [minutes: number]
  hold: [minutes: number]
}>()

const id = useId()
const WIND = [0, 10, 20, 30]
const HOLD = [30, 60, 120]
/** A stored length that isn't one of the choices stays, until another is picked. */
const choices = (listed: number[], value: number) => (listed.includes(value) ? listed : [...listed, value])
  .map(minutes => ({ minutes, text: (minutes === 0 ? 'Off' : minutesLabel(minutes)) + (listed.includes(minutes) ? '' : ' · Current') }))

const night = computed(() => {
  const morning = nextDay(props.evening)
  const bedtime = atTime(props.evening, props.bedtime)
  const okayAt = atTime(morning, props.okayTime)
  return { windStart: atTime(props.evening, props.bedtime, props.windDown), bedtime, wakeAt: atTime(morning, props.okayTime, props.wake), okayAt }
})
const end = computed(() => {
  const held = new Date(night.value.okayAt.getTime() + props.hold * 60_000)
  const story = atTime(nextDay(props.evening), props.nextBedtime, props.windDown)
  return props.auto && story < held
    ? { at: story, line: `Until ${formatClockTime(story)}, when Story time begins` }
    : { at: held, line: `For ${minutesLabel(props.hold)} · until ${formatClockTime(held)}` }
})
const story = computed(() => formatClockTime(night.value.windStart))

const cards = computed(() => {
  const line: Record<LightMode, string> = {
    bedtime: props.windDown > 0 ? `${props.windDown} min before bed` : 'Off · Every night',
    night: 'Bedtime',
    wake: `${props.wake} min before getting up`,
    awake: end.value.line
  }
  const edits: Record<LightMode, string> = { bedtime: 'edit length', night: 'edit bedtime', wake: 'edit length', awake: 'edit time' }
  // A value that can't be saved is marked on its picture, whichever is open.
  const bad: Partial<Record<LightMode, string>> = {}
  if (props.typed.bedtime !== undefined) bad.night = 'Check this time'
  if (props.typed.wake !== undefined) bad.wake = 'Check this length'
  if (props.typed.okayTime !== undefined) bad.awake = 'Check this time'
  return stagesOf(night.value, { autoSchedule: props.auto, windDownMinutes: props.windDown }).map(stage => ({
    ...stage,
    line: bad[stage.key] ?? line[stage.key],
    bad: stage.key in bad,
    name: `${stage.label}, ${stage.time}, ${line[stage.key].replace(/ · /g, ', ').replace(/ min\b/g, ' minutes')}, ${edits[stage.key]}${props.current === stage.key ? ', on now' : ''}${stage.key in bad ? `, ${bad[stage.key]!.toLowerCase()}` : ''}`
  }))
})

const editor = ref<HTMLElement | null>(null)
const setEditor = (element: unknown): void => { editor.value = element as HTMLElement | null }
const heading = ref<HTMLElement | null>(null)
const setHeading = (element: unknown): void => { heading.value = element as HTMLElement | null }
watch(() => props.selected, async selected => {
  if (!selected) return
  await nextTick()
  heading.value?.focus({ preventScroll: true })
  // All of it, so that its field is on screen too.
  editor.value?.scrollIntoView?.({ block: 'nearest' })
})

// An empty field is only said to be wrong once it is left.
const left = reactive<Record<keyof Typed, boolean>>({ bedtime: false, okayTime: false, wake: false })
watch(() => props.selected, () => { left.bedtime = left.okayTime = left.wake = false })
const problemOf = (field: keyof Typed): string | null => {
  const text = props.typed[field]
  if (text === undefined || (text === '' && !left[field])) return null
  return field === 'wake' ? lengthProblem(text) : timeProblem(field, text)
}
const value = (event: Event): string => (event.target as HTMLInputElement).value
const slide = (event: Event): void => emit('wake', Number(value(event)))
</script>

<template>
  <div class="night" :class="{ 'night--open': selected }">
    <ol class="night__grid" role="list">
      <li v-for="card in cards" :key="card.key" class="night__one" role="listitem">
        <button
          :id="`${id}-card-${card.key}`"
          type="button"
          class="night__card"
          :class="{ 'night__card--open': selected === card.key, 'night__card--bad': card.bad }"
          :data-stage="card.key"
          :aria-label="card.name"
          :aria-expanded="selected === card.key"
          :aria-controls="selected === card.key ? `${id}-editor` : undefined"
          :aria-current="current === card.key ? 'step' : undefined"
          @click="emit('select', selected === card.key ? null : card.key)"
        >
          <span class="night__art"><img :srcset="BEDROOM_ART[card.key]" :sizes="BEDROOM_SIZES" alt="" decoding="async" draggable="false"></span>
          <span class="night__words">
            <span class="night__name">{{ card.label }}</span>
            <span class="night__time">{{ card.time }}</span>
            <span class="night__line">{{ card.line }}</span>
          </span>
          <span v-if="current === card.key" class="night__now" aria-hidden="true">Now</span>
          <span class="night__chevron" aria-hidden="true">›</span>
        </button>

        <div v-if="selected === card.key" :id="`${id}-editor`" :ref="setEditor" class="night__editor" role="group" :aria-labelledby="`${id}-heading`">
          <div class="night__about">
            <h4 :id="`${id}-heading`" :ref="setHeading" class="night__heading" tabindex="-1">{{ card.label }}</h4>
            <p v-if="card.key === 'bedtime'" class="night__help">{{ windDown > 0 ? `Starts at ${story}. Moves with bedtime.` : 'Story time is skipped.' }}</p>
            <template v-else-if="card.key === 'night'">
              <p :id="`${id}-bounds`" class="night__help">3:00 PM to 11:59 PM</p>
              <p class="night__help">{{ windDown > 0 ? `Story time starts at ${story}.` : 'Story time is off.' }}</p>
              <p v-if="!auto" class="night__help">Used when Run automatically is on.</p>
            </template>
            <p v-else-if="card.key === 'wake'" class="night__help">Starts at {{ formatClockTime(night.wakeAt) }}. Okay to get up! stays at {{ formatClockTime(night.okayAt) }}.</p>
            <p v-else :id="`${id}-bounds`" class="night__help">{{ mornings }} · 4:00 AM to 1:00 PM</p>
          </div>

          <fieldset v-if="card.key === 'bedtime'" class="night__fields">
            <legend class="night__label">Length · Every night</legend>
            <label v-for="choice in choices(WIND, windDown)" :key="choice.minutes" class="night__chip">
              <input type="radio" :name="`${id}-wind`" :checked="windDown === choice.minutes" @change="emit('wind', choice.minutes)">
              <span>{{ choice.text }}</span>
            </label>
          </fieldset>

          <div v-else-if="card.key === 'night'" class="night__field">
            <label class="night__label" :for="`${id}-bedtime`">Bedtime</label>
            <input
              :id="`${id}-bedtime`" type="time" class="night__input" min="15:00" max="23:59" step="60"
              :value="typed.bedtime ?? bedtime" :aria-invalid="typed.bedtime !== undefined"
              :aria-describedby="`${id}-bounds ${id}-bedtime-problem`"
              @input="emit('time', 'bedtime', value($event))" @blur="left.bedtime = true"
            >
            <p :id="`${id}-bedtime-problem`" class="night__problem" :role="left.bedtime ? 'alert' : undefined">{{ problemOf('bedtime') }}</p>
          </div>

          <div v-else-if="card.key === 'wake'" class="night__length">
            <span class="night__label">Length · Every night <output>{{ wake }} min</output></span>
            <div class="night__slide">
              <input type="range" class="slider" min="1" max="60" step="1" :value="wake" aria-label="Almost time length in minutes" :aria-valuetext="`${wake} minutes`" @input="slide">
              <span class="night__ends" aria-hidden="true"><span>1 min</span><span>60 min</span></span>
            </div>
            <label class="night__minutes">
              <span>Minutes</span>
              <input
                type="number" class="night__input" min="1" max="60" step="1" inputmode="numeric"
                :value="typed.wake ?? wake" :aria-invalid="typed.wake !== undefined" :aria-describedby="`${id}-wake-problem`"
                @input="emit('wake-text', value($event))" @blur="left.wake = true"
              >
            </label>
            <p :id="`${id}-wake-problem`" class="night__problem" :role="left.wake ? 'alert' : undefined">{{ problemOf('wake') }}</p>
          </div>

          <template v-else>
            <div class="night__field">
              <label class="night__label" :for="`${id}-okay`">Start time</label>
              <input
                :id="`${id}-okay`" type="time" class="night__input" :min="OKAY_TIME_EARLIEST" :max="OKAY_TIME_LATEST" step="60"
                :value="typed.okayTime ?? okayTime" :aria-invalid="typed.okayTime !== undefined"
                :aria-describedby="`${id}-bounds ${id}-okay-problem`"
                @input="emit('time', 'okayTime', value($event))" @blur="left.okayTime = true"
              >
              <p :id="`${id}-okay-problem`" class="night__problem" :role="left.okayTime ? 'alert' : undefined">{{ problemOf('okayTime') }}</p>
            </div>
            <fieldset class="night__fields">
              <legend class="night__label">Show for · Every night</legend>
              <label v-for="choice in choices(HOLD, hold)" :key="choice.minutes" class="night__chip">
                <input type="radio" :name="`${id}-hold`" :checked="hold === choice.minutes" @change="emit('hold', choice.minutes)">
                <span>{{ choice.text }}</span>
              </label>
            </fieldset>
          </template>
        </div>
      </li>
    </ol>
  </div>
</template>

<style scoped>
.night { container-type: inline-size; color: #fff3e2; text-align: left; }
.night__grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.5rem; }
/* The card and its editor are placed by the grid itself, so the editor can span it. */
.night__one { display: contents; }

/* A row, as on a phone. */
.night__card {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 12px;
  width: 100%;
  min-height: 84px;
  padding: 8px 28px 8px 8px;
  text-align: left;
  background: #151f2d;
  border: 1px solid #404957;
  border-radius: 16px;
  overflow: hidden;
}
.night__card--open { background: #222731; border-color: #baa083; }
.night__card--bad { border-color: #f5c77e; }
.night__card--bad .night__line { color: #f5c77e; font-weight: 600; }
.night__art { flex: none; width: 64px; height: 64px; border-radius: 10px; overflow: hidden; }
.night__art img { display: block; width: 100%; height: 100%; object-fit: cover; filter: brightness(.9); }
.night__words { display: flex; flex: 1 1 7rem; flex-direction: column; min-width: 0; overflow-wrap: anywhere; line-height: 1.4; }
.night__name { font-weight: 600; font-size: 0.9375rem; font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif; }
.night__time { font-weight: 700; font-size: 1.375rem; line-height: 1.2; font-variant-numeric: tabular-nums; color: #ffe6c7; }
.night__line { font-size: 0.75rem; color: #b9bfcb; }
.night__now { position: absolute; top: 0.5rem; right: 0.5rem; padding: 0 0.5rem; font-size: 0.6875rem; font-weight: 600; color: #ffe6c7; background: #101722; border: 1px solid #baa083; border-radius: 8px; }
.night__chevron { position: absolute; right: 12px; bottom: 12px; font-size: 1.125rem; line-height: 1; }

.night__editor {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 1rem;
  padding: 0.625rem min(0.875rem, 14px);
  background: #191e28;
  border: 1px solid #8a765e;
  border-radius: 14px;
}
.night__about { flex: 1 1 14rem; min-width: 0; }
.night__heading { font-weight: 600; font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif; outline: none; }
.night__heading:focus-visible { outline: 3px solid #c5a783; outline-offset: 3px; }
.night__help { font-size: 0.75rem; color: #b9bfcb; }
.night__label { display: block; font-size: 0.75rem; color: #b9bfcb; }
.night__label output { margin-left: 0.5rem; font-size: 0.9375rem; font-weight: 600; color: #ffe6c7; }
.night__field { min-width: min(100%, 11rem); }
.night__input { display: block; margin-top: 0.375rem; width: 100%; min-width: 0; min-height: 44px; padding: 0 0.75rem; font-size: 1.25rem; font-variant-numeric: tabular-nums; color: #fff3e2; background: #05070d; border: 1px solid #404957; border-radius: 10px; color-scheme: dark; }
.night__input[aria-invalid='true'] { border-color: #f5c77e; }
.night__problem:not(:empty) { margin-top: 0.25rem; padding: 0.25rem 0.5rem; font-size: 0.8125rem; color: #f5c77e; background: #342719; border-radius: 8px; }
.night__fields { display: flex; flex-wrap: wrap; gap: 0.5rem; min-width: 0; }
.night__fields legend { float: left; width: 100%; }
.night__chip { position: relative; display: flex; cursor: pointer; }
.night__chip input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.night__chip span { display: flex; align-items: center; justify-content: center; min-width: 44px; min-height: 44px; padding: 0 0.75rem; background: #1b2432; border: 1px solid #404957; border-radius: 12px; pointer-events: none; }
.night__chip input:checked + span { background: #37322e; border-color: #baa083; }
.night__chip input:focus-visible + span { outline: 3px solid #c5a783; outline-offset: 3px; }
.night__length { display: flex; flex-wrap: wrap; align-items: end; gap: 0 1rem; flex: 2 1 18rem; min-width: 0; }
.night__length > .night__label, .night__length > .night__problem { width: 100%; }
.night__slide { flex: 1 1 10rem; min-width: 0; }
.night__slide .slider { height: 44px; touch-action: manipulation; }
.night__ends { display: flex; justify-content: space-between; font-size: 0.75rem; color: #b9bfcb; }
.night__minutes { width: 6rem; font-size: 0.75rem; color: #b9bfcb; }

.night__card:focus-visible { outline: 3px solid #c5a783; outline-offset: 3px; }
/* Close to its box, clear of the label above. */
.night__input:focus-visible { outline: 3px solid #c5a783; outline-offset: 2px; }

/* A large screen: each picture as wide as its card, with the window, the bed and
   the bunny inside the cut, and no bars beside it. */
@media (min-height: 560px) {
  @container (min-width: 30rem) {
    .night__grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.75rem; }
    .night__card { flex-direction: column; flex-wrap: nowrap; align-items: stretch; justify-content: flex-start; gap: 0; padding: 0; }
    /* With large text a card stays short enough to be seen whole. */
    .night__art { width: 100%; height: auto; max-height: 29vh; aspect-ratio: 1024 / 883; border-radius: 0; }
    .night__art img { object-position: 50% 16%; }
    .night__words { flex: none; padding: 0.5rem 1.5rem 0.5rem 0.75rem; line-height: 1.3; }
    .night__name { font-size: 1rem; }
    .night__time { font-size: 1.5rem; }
    .night__line { font-size: 0.8125rem; }
    .night__editor { order: 1; }
  }
  @container (min-width: 46rem) {
    .night__grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  }
}
/* An iPad held upright: a little shorter, from the window to the bunny's feet. */
@media (min-height: 560px) and (orientation: portrait) {
  @container (min-width: 30rem) {
    .night__art { aspect-ratio: 1024 / 850; }
    .night__art img { object-position: 50% 24%; }
  }
}
/* Very large text on a small phone: the words alone, so that a card can be seen whole. */
@container (max-width: 12rem) {
  .night__art { display: none; }
}
/* A short laptop: tighter words and editor, so the pictures keep their size. */
@media (min-width: 1280px) and (min-height: 560px) and (max-height: 860px) {
  .night__words { padding-block: 0.25rem; }
  .night__editor { padding-block: 0.375rem; }
}
/* On its side: four across, small pictures. */
@media (max-height: 559px) {
  @container (min-width: 24rem) {
    .night__grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .night__editor { order: 1; }
  }
  @container (min-width: 44rem) {
    .night__grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .night__card { flex-direction: column; flex-wrap: nowrap; align-items: flex-start; justify-content: flex-start; gap: 4px; padding-right: 8px; }
    .night__words { flex: none; }
    .night__art { width: 56px; height: 56px; }
    .night__name { font-size: 0.875rem; }
    .night__time { font-size: 1.25rem; }
  }
}
</style>

<script lang="ts">
export interface Times { bedtime: string; okayTime: string; windDown: number; wake: number; hold: number }
</script>
<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import type { LightMode, Settings } from '../types'
import type { Override } from '../utils/routine'
import { FIELD_NAMES, checkLine, impactLine, isValidTime, lengthProblem, nextDay, tonightOf } from '../utils/scheduleEditor'
import { buildSameSchedule } from '../utils/settings'
import NightPlanEditor, { type Typed } from './NightPlanEditor.vue'

// The plan for somebody new, beside the pictures their child will see. Nothing
// counts before Save times.

const props = defineProps<{ settings: Settings; currentTime?: Date; override?: Override | null }>()
const emit = defineEmits<{ save: [times: Times]; back: [] }>()

const now = computed(() => props.currentTime ?? new Date())
const today = props.settings.schedule[now.value.getDay()]
const times = reactive<Times>({
  bedtime: today.bedtime, okayTime: today.okayTime,
  windDown: props.settings.windDownMinutes, wake: props.settings.wakeDuration, hold: props.settings.awakeHoldMinutes
})
const typed = reactive<Typed>({})
const selected = ref<LightMode | null>(null)
const heading = ref<HTMLElement | null>(null)
onMounted(() => heading.value?.focus())

const setTime = (field: 'bedtime' | 'okayTime', text: string): void => {
  if (isValidTime(field, text)) {
    delete typed[field]
    times[field] = text
  } else typed[field] = text
}
const setWake = (minutes: number): void => {
  delete typed.wake
  times.wake = minutes
}
const setWakeText = (text: string): void => {
  if (lengthProblem(text)) typed.wake = text
  else setWake(Number(text))
}

const evening = computed(() => tonightOf(now.value, props.settings))
const blocked = computed(() => checkLine((Object.keys(FIELD_NAMES) as (keyof Typed)[]).filter(field => typed[field] !== undefined).map(field => FIELD_NAMES[field])))
const invalid = computed(() => blocked.value !== '')
const impact = computed(() => impactLine({
  now: now.value,
  saved: props.settings,
  next: {
    ...props.settings,
    schedule: buildSameSchedule({ bedtime: times.bedtime, okayTime: times.okayTime }),
    windDownMinutes: times.windDown, wakeDuration: times.wake, awakeHoldMinutes: times.hold
  },
  override: props.override ?? null
}))
const save = (): void => { if (!invalid.value) emit('save', { ...times }) }

// Esc closes the open times first.
const onEscape = (event: KeyboardEvent): void => {
  if (!selected.value) return
  event.stopPropagation()
  selected.value = null
}
</script>

<template>
  <form class="tonight" novalidate @submit.prevent="save" @keydown.esc="onEscape">
    <h1 ref="heading" tabindex="-1" class="tonight__title">Tonight’s plan</h1>
    <p class="tonight__text">The same every day. You can change single nights later in Settings.</p>
    <p class="tonight__night">{{ evening.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' }) }} → {{ nextDay(evening).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' }) }}</p>
    <NightPlanEditor
      :bedtime="times.bedtime"
      :okay-time="times.okayTime"
      :next-bedtime="times.bedtime"
      :wind-down="times.windDown"
      :wake="times.wake"
      :hold="times.hold"
      :auto="settings.autoSchedule"
      :evening="evening"
      :typed="typed"
      :selected="selected"
      mornings="Every morning"
      @select="stage => { selected = stage }"
      @time="setTime"
      @wake-text="setWakeText"
      @wake="setWake"
      @wind="minutes => { times.windDown = minutes }"
      @hold="minutes => { times.hold = minutes }"
    />
    <p class="tonight__impact">{{ impact }}</p>
    <p v-if="blocked" class="tonight__blocked" role="status">{{ blocked }}</p>
    <div class="tonight__actions">
      <button type="submit" class="tonight__save" :disabled="invalid">Save times</button>
      <button type="button" class="tonight__back" @click="emit('back')">Back</button>
    </div>
  </form>
</template>

<style scoped>
.tonight {
  @apply mx-auto flex w-full flex-col;
  min-height: 100%;
  max-width: 60rem;
  padding: max(1.5rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) 0 max(1rem, env(safe-area-inset-left));
}
.tonight__title { @apply mt-auto font-semibold outline-none; font-size: 1.625rem; font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif; }
.tonight__text { @apply mt-1 text-sm text-[#fff3e2]/80; }
.tonight__night { @apply mb-3 mt-1 text-sm text-[#b9bfcb]; }
.tonight__impact { @apply mt-3 rounded-xl border px-3 py-2 text-sm; color: #d3dfd5; background: #17251f; border-color: #385345; }
.tonight__blocked { @apply mt-3 text-sm; color: #f5c77e; }
.tonight__actions { @apply mb-auto mt-5 flex flex-wrap gap-3; padding-bottom: max(1.5rem, env(safe-area-inset-bottom)); }
.tonight__save, .tonight__back { @apply rounded-2xl px-5 font-semibold transition-colors; min-height: 48px; }
.tonight__save { @apply bg-[#ffe6c7] text-[#27180e] hover:bg-white disabled:opacity-60; }
.tonight__back { @apply border border-[#ffe6c7]/50 hover:bg-white/10; }
/* A wide, low screen: less room around, so that more of the night is in view. */
@container room (min-width: 50rem) and (max-height: 48rem) {
  .tonight { padding-top: max(.75rem, env(safe-area-inset-top)); }
  .tonight__night, .tonight__impact, .tonight__blocked { margin-bottom: 0; margin-top: .5rem; }
  .tonight__night { margin-bottom: .5rem; }
  .tonight__actions { margin-top: .75rem; padding-bottom: max(.75rem, env(safe-area-inset-bottom)); }
}
</style>

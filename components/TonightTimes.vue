<script lang="ts">
export interface Times { bedtime: string; okayTime: string; windDown: number; wake: number; hold: number }
</script>
<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import type { Settings } from '../types'
import { OKAY_TIME_EARLIEST, OKAY_TIME_LATEST, scheduleTimeError } from '../utils/settings'
import { stagesOf } from '../utils/stages'
import StagePictures from './StagePictures.vue'

// The plan for somebody new, beside the pictures their child will see. Nothing
// counts before Save times.

const props = defineProps<{ settings: Settings }>()
const emit = defineEmits<{ save: [times: Times]; back: [] }>()

const today = props.settings.schedule[new Date().getDay()]
const times = reactive<Times>({
  bedtime: today.bedtime, okayTime: today.okayTime,
  windDown: props.settings.windDownMinutes, wake: props.settings.wakeDuration, hold: props.settings.awakeHoldMinutes
})
const heading = ref<HTMLElement | null>(null)
onMounted(() => heading.value?.focus())

const at = (time: string, before = 0): Date => {
  const [hours, minutes] = time.split(':').map(Number)
  return new Date(2000, 0, 2, hours, minutes - before)
}
// Sliders, as in Settings: Safari gives every drop-down list an inline style,
// which the security policy blocks.
const CHOICES = { windDown: [0, 10, 20, 30], wake: [5, 10, 15, 20, 30, 45, 60], hold: [30, 60, 120] }
type Choice = keyof typeof CHOICES
const said = (key: Choice): string => {
  const minutes = times[key]
  if (minutes === 0) return 'Skip it'
  return minutes >= 60 ? `${minutes / 60} hour${minutes > 60 ? 's' : ''}` : `${minutes} minutes`
}
const slider = (key: Choice) => ({
  type: 'range', min: 0, max: CHOICES[key].length - 1, step: 1, class: 'slider',
  value: Math.max(0, CHOICES[key].indexOf(times[key])), 'aria-valuetext': said(key),
  onInput: (event: Event) => { times[key] = CHOICES[key][Number((event.target as HTMLInputElement).value)] }
})

const problem = computed(() => scheduleTimeError('bedtime', times.bedtime) ?? scheduleTimeError('okayTime', times.okayTime))
// While a time is half typed, its card shows the one from before.
const shown = computed(() => {
  const bedtime = scheduleTimeError('bedtime', times.bedtime) ? today.bedtime : times.bedtime
  const okayTime = scheduleTimeError('okayTime', times.okayTime) ? today.okayTime : times.okayTime
  return stagesOf(
    { windStart: at(bedtime, times.windDown), bedtime: at(bedtime), wakeAt: at(okayTime, times.wake), okayAt: at(okayTime) },
    { autoSchedule: true, windDownMinutes: times.windDown }
  )
})
const save = (): void => { if (!problem.value) emit('save', { ...times }) }
</script>

<template>
  <form class="tonight" @submit.prevent="save">
    <h1 ref="heading" tabindex="-1" class="tonight__title">Tonight’s plan</h1>
    <p class="tonight__text">The same every day. You can change single days later in Settings.</p>
    <StagePictures :stages="shown">
      <template #default="{ stage }">
        <label v-if="stage.key === 'bedtime'" class="tonight__field"><span>Story time before bed: <b>{{ said('windDown') }}</b></span>
          <input v-bind="slider('windDown')" aria-label="Story time before bed">
        </label>
        <label v-else-if="stage.key === 'night'" class="tonight__field">Bedtime
          <input v-model="times.bedtime" type="time" min="15:00" max="23:59" required>
        </label>
        <label v-else-if="stage.key === 'wake'" class="tonight__field"><span>Almost time before getting up: <b>{{ said('wake') }}</b></span>
          <input v-bind="slider('wake')" aria-label="Almost time before getting up">
        </label>
        <template v-else>
          <label class="tonight__field">Okay to get up
            <input v-model="times.okayTime" type="time" :min="OKAY_TIME_EARLIEST" :max="OKAY_TIME_LATEST" required>
          </label>
          <label class="tonight__field"><span>Light stays on: <b>{{ said('hold') }}</b></span>
            <input v-bind="slider('hold')" aria-label="Light stays on">
          </label>
        </template>
      </template>
    </StagePictures>
    <p v-if="problem" class="tonight__problem" role="alert">{{ problem }}</p>
    <div class="tonight__actions">
      <button type="submit" class="tonight__save" :disabled="problem !== null">Save times</button>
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
.tonight__text { @apply mb-4 mt-1 text-sm text-[#fff3e2]/80; }
.tonight__field { @apply mt-3 block text-sm text-white/80; }
.tonight__field input[type='time'] { @apply mt-1 block w-full min-w-0 rounded-lg border border-white/30 bg-[#05070d] px-2 text-base text-white; min-height: 48px; color-scheme: dark; }
.tonight__field b { @apply font-semibold text-white; }
.tonight__problem { @apply mt-4 text-amber-300; }
.tonight__actions { @apply mb-auto mt-5 flex flex-wrap gap-3; padding-bottom: max(1.5rem, env(safe-area-inset-bottom)); }
.tonight__save, .tonight__back { @apply rounded-2xl px-5 font-semibold transition-colors; min-height: 48px; }
.tonight__save { @apply bg-[#ffe6c7] text-[#27180e] hover:bg-white disabled:opacity-60; }
.tonight__back { @apply border border-[#ffe6c7]/50 hover:bg-white/10; }
/* As tall as the screen, so that the pictures give way to the rest. */
@container room (min-width: 50rem) { .tonight { --stages-least: 21rem; height: 100%; } }
@container room (min-width: 50rem) and (max-height: 48rem) {
  .tonight { padding-top: max(.75rem, env(safe-area-inset-top)); }
  .tonight__text { margin-bottom: .5rem; }
  .tonight__actions { margin-top: .75rem; padding-bottom: max(.75rem, env(safe-area-inset-bottom)); }
}
</style>

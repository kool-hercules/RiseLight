<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { useMonitorViewer } from '../../composables/useMonitorViewer'
import { useRoomRemote } from '../../composables/useRoomRemote'
import { MODE_PRESENTATION } from '../../utils/modes'
import { colorName } from '../../utils/roomControl/lightColors'
import { LEVEL_STEP, LOWEST_LEVEL } from '../../utils/roomControl/messages'
import type { Problem } from '../../utils/roomControl/phone'
import { formatClockTime } from '../../utils/time'

// Under a room's picture, never over it: its light, and what a parent can
// change about it. What it shows is what the iPad last said.
const props = defineProps<{ viewer: ReturnType<typeof useMonitorViewer>; name: string }>()
const remote = useRoomRemote(props.viewer)
const { state, changing } = remote

const open = ref(false)
const button = ref<HTMLElement | null>(null)
const light = computed(() => remote.room.value?.light ?? null)
const ready = computed(() => state.value === 'ready')
const on = computed(() => light.value !== null && light.value.phase !== 'inactive')
const summary = computed(() => !ready.value || !light.value ? 'Checking…' : !on.value ? 'Off' : light.value.level === null ? 'On' : `On, ${light.value.level}%`)

const PROBLEMS: Record<Problem, string> = {
  changed: 'Not changed: the light had just changed. This is how it is now.',
  'no-answer': 'No answer from the iPad. Checking how the light is…',
  lost: 'Connection lost. Checking how the light is…',
  unsure: 'Not changed: the iPad needs internet to check this phone.',
  access: 'This phone can’t change this room.',
  value: 'Not changed: the iPad didn’t allow that.',
  'not-now': 'Not changed: that isn’t possible just now.',
  busy: 'Not changed: too many changes at once. Wait a moment.',
  failed: 'Not changed: that didn’t work on the iPad.'
}
const plan = computed(() => {
  if (!light.value) return ''
  const { phase, next } = light.value
  const at = next === null ? null : formatClockTime(new Date(next))
  if (phase === 'inactive') return at ? `Comes on by itself at ${at}.` : 'Stays off until someone turns it on.'
  if (phase === 'wake') return `Sunrise: it changes by itself${at ? ` until ${at}` : ''}.`
  return `${MODE_PRESENTATION[phase].label}${at ? `. The plan takes over at ${at}.` : '.'}`
})
const words = computed(() => {
  const next = changing.value
  if (next) return next.on !== undefined ? `Turning ${next.on ? 'on' : 'off'}…` : next.level !== undefined ? `Changing to ${next.level}%…` : 'Changing the colour…'
  if (remote.problem.value) return PROBLEMS[remote.problem.value]
  return ready.value ? plan.value : 'Checking how the light is…'
})

const step = (by: number): void => {
  const level = remote.step(by)
  if (level !== null) remote.change({ level })
}
const atEnd = (by: number): boolean => {
  const level = remote.step(0)
  return level === null || (by < 0 ? level <= LOWEST_LEVEL : level >= 100)
}
const nameOf = (color: string): string => color === light.value?.colors[0] ? `Usual colour, ${colorName(color)}` : colorName(color)

const panel = ref<HTMLElement | null>(null)
const toggle = async (): Promise<void> => {
  open.value = !open.value
  await nextTick()
  panel.value?.scrollIntoView({ block: 'nearest' })
}
const close = (): void => {
  open.value = false
  void nextTick(() => button.value?.focus({ preventScroll: true }))
}
watch(() => state.value === 'none' || state.value === 'old' || state.value === 'unsure', gone => { if (gone) open.value = false })
</script>

<template>
  <section v-if="state !== 'none'" class="room-control" :aria-label="`Light in ${name}`" @keydown.esc="close">
    <p v-if="state === 'old'" class="room-control__note">To change the light from here, reload RiseLight on the iPad.</p>
    <p v-else-if="state === 'unsure'" class="room-control__note">The iPad needs internet before the light can be changed from here.</p>
    <template v-else>
      <button ref="button" class="room-control__open" :aria-expanded="open" :aria-label="`Light in ${name}: ${summary}`" @click="toggle">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7.5 15h5M8.5 17.5h3M10 2.5a5 5 0 0 0-3 9c.6.5 1 1.2 1 2h4c0-.8.4-1.5 1-2a5 5 0 0 0-3-9z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
        <span class="room-control__word">Light</span>
        <span class="room-control__now" data-testid="light-now">{{ summary }}</span>
        <svg class="room-control__arrow" viewBox="0 0 20 20" aria-hidden="true"><path :d="open ? 'M5 12.5l5-5 5 5' : 'M5 7.5l5 5 5-5'" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
      </button>
      <div v-if="open" ref="panel" class="room-control__panel">
        <div class="room-control__row">
          <button class="room-control__switch" role="switch" :aria-checked="on" :aria-disabled="!ready" aria-label="Light" @click="remote.change({ on: !on })">{{ !light ? '…' : on ? 'Turn off' : 'Turn on' }}</button>
          <div v-if="light && light.level !== null" class="room-control__level" role="group" aria-label="Brightness">
            <button aria-label="Darker" :aria-disabled="!ready || atEnd(-1)" @click="step(-LEVEL_STEP)">−</button>
            <span aria-hidden="true">{{ light.level }}%</span>
            <button aria-label="Brighter" :aria-disabled="!ready || atEnd(1)" @click="step(LEVEL_STEP)">+</button>
          </div>
        </div>
        <div v-if="light && light.colors.length" class="room-control__colors" role="group" aria-label="Colour">
          <button v-for="color in light.colors" :key="color" :aria-label="nameOf(color)" :aria-pressed="color === light.color" :aria-disabled="!ready" @click="color !== light.color && remote.change({ color })"><span :style="{ backgroundColor: color }" /></button>
        </div>
        <p class="room-control__words" role="status">{{ words }}</p>
      </div>
    </template>
  </section>
</template>

<style scoped>
.room-control { @apply mx-auto flex w-full max-w-md shrink-0 flex-col gap-1 px-2 text-sm; }
.room-control__note { @apply px-1 py-1 text-center text-xs text-white/65; }
/* The notices stay at the foot of the page: what scrolls into sight stops above them. */
.room-control__panel, .room-control button { scroll-margin-bottom: 5.5rem; }
.room-control button { touch-action: manipulation; }
.room-control__open { @apply flex min-h-[2.75rem] w-full items-center gap-2 rounded-2xl bg-white/10 px-3 text-left; }
.room-control__open svg { @apply h-5 w-5 shrink-0; }
.room-control__word { @apply font-semibold; }
.room-control__now { @apply min-w-0 flex-1 truncate text-right text-white/75; }
.room-control__panel { @apply flex flex-col gap-2 rounded-2xl bg-[#111827] p-2; }
.room-control__row { @apply flex flex-wrap gap-2; }
.room-control__switch { @apply rounded-xl bg-white/15 px-3 font-semibold; min-height: 48px; flex: 1 1 6rem; }
.room-control__level { @apply flex items-center justify-between rounded-xl bg-white/10; flex: 1.5 1 9.5rem; }
.room-control__level button { @apply shrink-0 rounded-xl bg-white/15 text-2xl leading-none; height: 48px; width: 52px; }
.room-control__level span { @apply font-semibold; font-variant-numeric: tabular-nums; }
.room-control__colors { @apply flex justify-between gap-1; }
.room-control__colors button { @apply flex flex-1 items-center justify-center rounded-xl; min-height: 44px; }
.room-control__colors span { @apply h-7 w-7 rounded-full opacity-80; }
.room-control__colors [aria-pressed=true] { @apply bg-white/15; box-shadow: inset 0 0 0 2px #fff; }
/* Two lines always, so that nothing moves under a finger when the words change. */
.room-control__words { @apply px-1 text-xs leading-tight text-white/75; min-height: 2.5em; overflow-wrap: anywhere; }
.room-control [aria-disabled=true] { @apply opacity-40; }
@media (orientation: landscape) and (max-height: 500px) {
  .room-control { @apply max-w-none px-1; }
  .room-control__panel { @apply gap-1 p-1; }
  .room-control__row { @apply gap-1; }
  .room-control__switch, .room-control__level button { min-height: 44px; height: 44px; }
}
</style>

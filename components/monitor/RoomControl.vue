<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { useMonitorViewer } from '../../composables/useMonitorViewer'
import type { AmbientSoundId } from '../../types'
import { useRoomRemote } from '../../composables/useRoomRemote'
import { AMBIENT_SOUNDS } from '../../utils/ambient'
import { MODE_PRESENTATION } from '../../utils/modes'
import { colorName } from '../../utils/roomControl/lightColors'
import { LEVEL_STEP, LOWEST_LEVEL, type Part } from '../../utils/roomControl/messages'
import type { Problem } from '../../utils/roomControl/phone'
import { formatClockTime } from '../../utils/time'

// Under a room's picture, never over it: its light, its sound and which camera
// is on, and what a parent can change about them. What it shows is what the iPad last said.
const props = defineProps<{ viewer: ReturnType<typeof useMonitorViewer>; name: string }>()
const remote = useRoomRemote(props.viewer)
const { state, changing } = remote

const NAMES: Record<Part, string> = { light: 'Light', sound: 'Sound', camera: 'Camera' }
const open = ref<Part | null>(null)
const tabs = ref<HTMLElement | null>(null)
const panel = ref<HTMLElement | null>(null)
const light = computed(() => remote.room.value?.light ?? null)
const sound = computed(() => remote.room.value?.sound ?? null)
const camera = computed(() => remote.room.value?.camera ?? null)
/** The camera only where there is another one. */
const parts = computed<Part[]>(() => ['light', ...(sound.value ? ['sound'] as const : []), ...(camera.value?.can ? ['camera'] as const : [])])
const otherCamera = computed(() => camera.value?.facing === 'environment' ? 'user' : 'environment')
const SIDES = { user: 'front', environment: 'back' }
const ready = computed(() => state.value === 'ready')
const on = computed(() => light.value !== null && light.value.phase !== 'inactive')
const soundName = (id: AmbientSoundId): string => AMBIENT_SOUNDS.find(sound => sound.id === id)?.label ?? 'Another sound'
/** Those this page has a name for. */
const sounds = computed(() => AMBIENT_SOUNDS.filter(({ id }) => sound.value?.sounds.includes(id)))
/** What the big button plays. */
const usual = computed(() => sound.value?.usual ?? sounds.value[0]?.id ?? null)
const summary = (part: Part): string => {
  if (!ready.value || !light.value) return 'Checking…'
  if (part === 'camera') return camera.value?.facing === 'environment' ? 'Back' : 'Front'
  if (part === 'sound') return sound.value?.playing ? soundName(sound.value.playing) : 'Off'
  return !on.value ? 'Off' : light.value.level === null ? 'On' : `On, ${light.value.level}%`
}

const PROBLEMS: Record<Problem, (what: string) => string> = {
  changed: what => `Not changed: the ${what} had just changed. This is how it is now.`,
  'no-answer': what => `No answer from the iPad. Checking how the ${what} is…`,
  lost: what => `Connection lost. Checking how the ${what} is…`,
  unsure: () => 'Not changed: the iPad needs internet to check this phone.',
  access: () => 'This phone can’t change this room.',
  value: () => 'Not changed: the iPad didn’t allow that.',
  'not-now': () => 'Not changed: that isn’t possible just now.',
  busy: () => 'Not changed: too many changes at once. Wait a moment.',
  failed: what => what === 'camera' ? 'Not switched: the other camera gave no picture.' : 'Not changed: that didn’t work on the iPad.',
  tap: what => what === 'camera' ? 'Not switched: the iPad would ask first. Switch it in its Settings.' : 'Not playing: the iPad needs one tap on its screen first.'
}
const clock = (at: number): string => formatClockTime(new Date(at))
const lightPlan = computed(() => {
  if (!light.value) return ''
  const { phase, next } = light.value
  if (phase === 'inactive') return next === null ? 'Stays off until someone turns it on.' : `Comes on by itself at ${clock(next)}.`
  if (phase === 'wake') return `Sunrise: it changes by itself${next === null ? '' : ` until ${clock(next)}`}.`
  return `${MODE_PRESENTATION[phase].label}${next === null ? '.' : `. The plan takes over at ${clock(next)}.`}`
})
const soundPlan = computed(() => {
  if (!sound.value) return ''
  const { next, playing, usual } = sound.value
  if (!next) return playing ? 'Plays until someone stops it.' : 'Stays off until someone starts it.'
  if (next.what === 'stops') return `Stops by itself at ${clock(next.at)}.`
  return `${usual ? soundName(usual) : 'The usual sound'} starts by itself at ${clock(next.at)}.`
})
const words = computed(() => {
  const what = open.value ?? 'light'
  const { light: lit, sound: heard, camera: turning } = changing.value
  if (what === 'camera' && turning) return `Switching to the ${SIDES[turning.facing]} camera…`
  if (what === 'light' && lit) return lit.on !== undefined ? `Turning ${lit.on ? 'on' : 'off'}…` : lit.level !== undefined ? `Changing to ${lit.level}%…` : 'Changing the colour…'
  if (what === 'sound' && heard) return heard.volume !== undefined ? `Changing to ${heard.volume}%…` : heard.play ? `Starting ${soundName(heard.play).toLowerCase()}…` : 'Stopping…'
  const problem = remote.problem.value
  if (problem?.part === what) return PROBLEMS[problem.why](what)
  return !ready.value ? `Checking how the ${what} is…` : what === 'light' ? lightPlan.value : what === 'sound' ? soundPlan.value : 'The picture stops for a moment. You still hear the room.'
})

const step = (part: Part, by: number): void => {
  const to = remote.step(part, by)
  if (to === null) return
  if (part === 'light') remote.change('light', { level: to })
  else if (part === 'sound') remote.change('sound', { volume: to })
}
const atEnd = (part: Part, by: number): boolean => {
  const at = remote.step(part, 0)
  return at === null || (by < 0 ? at <= LOWEST_LEVEL : at >= 100)
}
const nameOf = (color: string): string => color === light.value?.colors[0] ? `Usual colour, ${colorName(color)}` : colorName(color)

const show = async (part: Part): Promise<void> => {
  open.value = open.value === part ? null : part
  await nextTick()
  // As much of it as there is room for under the whole picture, but always its first buttons.
  let around = tabs.value?.parentElement
  while (around && !around.querySelector('.room-picture')) around = around.parentElement
  for (const part of [panel.value, around?.querySelector('.room-picture'), panel.value?.querySelector('button')]) part?.scrollIntoView({ block: 'nearest' })
}
const close = (): void => {
  const at = open.value ? parts.value.indexOf(open.value) : -1
  open.value = null
  void nextTick(() => tabs.value?.querySelectorAll('button')[at]?.focus({ preventScroll: true }))
}
watch([state, parts], () => {
  if (state.value === 'none' || state.value === 'old' || state.value === 'unsure' || (open.value && !parts.value.includes(open.value) && ready.value)) open.value = null
})
</script>

<template>
  <section v-if="state !== 'none'" class="room-control" :aria-label="`Controls for ${name}`" @keydown.esc="close">
    <p v-if="state === 'old'" class="room-control__note">To change the light from here, reload RiseLight on the iPad.</p>
    <p v-else-if="state === 'unsure'" class="room-control__note">The iPad needs internet before the room can be changed from here.</p>
    <template v-else>
      <div ref="tabs" class="room-control__tabs">
        <button v-for="part in parts" :key="part" class="room-control__open" :class="{ 'room-control__open--now': open === part }" :aria-expanded="open === part" :aria-label="`${NAMES[part]} in ${name}: ${summary(part)}`" @click="show(part)">
          <span class="room-control__what">{{ NAMES[part] }}</span>
          <span class="room-control__now" :data-testid="`${part}-now`">{{ summary(part).replace('On, ', '') }}</span>
        </button>
      </div>
      <div v-if="open" ref="panel" class="room-control__panel" role="group" :aria-label="`${NAMES[open]} in ${name}`">
        <template v-if="open === 'light'">
          <div class="room-control__row">
            <button class="room-control__switch" role="switch" :aria-checked="on" :aria-disabled="!ready" aria-label="Light" @click="remote.change('light', { on: !on })">{{ !light ? '…' : on ? 'Turn off' : 'Turn on' }}</button>
            <div v-if="light && light.level !== null" class="room-control__level" role="group" aria-label="Brightness">
              <button aria-label="Darker" :aria-disabled="!ready || atEnd('light', -1)" @click="step('light', -LEVEL_STEP)">−</button>
              <span aria-hidden="true">{{ light.level }}%</span>
              <button aria-label="Brighter" :aria-disabled="!ready || atEnd('light', 1)" @click="step('light', LEVEL_STEP)">+</button>
            </div>
          </div>
          <div v-if="light && light.colors.length" class="room-control__colors" role="group" aria-label="Colour">
            <button v-for="color in light.colors" :key="color" :aria-label="nameOf(color)" :aria-pressed="color === light.color" :aria-disabled="!ready" @click="color !== light.color && remote.change('light', { color })"><span :style="{ backgroundColor: color }" /></button>
          </div>
        </template>
        <div v-else-if="open === 'camera'" class="room-control__row">
          <button class="room-control__switch" :aria-disabled="!ready || !!changing.camera" @click="!changing.camera && remote.change('camera', { facing: otherCamera })">Use the {{ SIDES[otherCamera] }} camera</button>
        </div>
        <template v-else-if="sound">
          <div class="room-control__row">
            <button class="room-control__switch" :aria-disabled="!ready || (!sound.playing && !usual)" @click="sound.playing ? remote.change('sound', { play: null }) : usual && remote.change('sound', { play: usual })">{{ sound.playing ? 'Stop' : usual ? `Play ${soundName(usual).toLowerCase()}` : 'Play' }}</button>
            <div class="room-control__level" role="group" aria-label="Volume in the room">
              <button aria-label="Quieter" :aria-disabled="!ready || atEnd('sound', -1)" @click="step('sound', -LEVEL_STEP)">−</button>
              <span><span class="sr-only">Volume </span>{{ sound.volume }}%</span>
              <button aria-label="Louder" :aria-disabled="!ready || atEnd('sound', 1)" @click="step('sound', LEVEL_STEP)">+</button>
            </div>
          </div>
          <div class="room-control__sounds" role="group" aria-label="Which sound">
            <button v-for="{ id, label } in sounds" :key="id" :aria-pressed="id === sound.playing" :aria-disabled="!ready" @click="id !== sound.playing && remote.change('sound', { play: id })">{{ label }}</button>
          </div>
        </template>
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
.room-control__tabs { @apply flex gap-1; }
/* As the volume in RoomStrip.vue: what it is, and under it how it is. */
.room-control__open { @apply flex min-h-[2.75rem] min-w-0 flex-1 flex-col items-center justify-center rounded-2xl bg-white/10 px-1 leading-tight; }
.room-control__open--now { @apply bg-white/25; }
.room-control__what { @apply text-xs text-white/75; }
.room-control__now { @apply max-w-full truncate font-semibold; }
.room-control__panel { @apply flex flex-col gap-2 rounded-2xl bg-[#111827] p-2; }
.room-control__row { @apply flex flex-wrap gap-2; }
.room-control__switch { @apply rounded-xl bg-white/15 px-2 font-semibold leading-tight; min-height: 48px; flex: 1 1 6rem; }
.room-control__level { @apply flex items-center justify-between rounded-xl bg-white/10; flex: 1.5 1 9.5rem; }
.room-control__level button { @apply shrink-0 rounded-xl bg-white/15 text-2xl leading-none; height: 48px; width: 52px; }
.room-control__level > span { @apply font-semibold; font-variant-numeric: tabular-nums; }
.room-control__colors { @apply flex justify-between gap-1; }
.room-control__colors button { @apply flex flex-1 items-center justify-center rounded-xl; min-height: 44px; }
.room-control__colors span { @apply h-7 w-7 rounded-full opacity-80; }
/* As many beside each other as their names allow. */
.room-control__sounds { @apply flex flex-wrap gap-1; }
.room-control__sounds button { @apply rounded-xl bg-white/10 px-1 text-xs leading-tight; min-height: 44px; flex: 1 1 21%; }
.room-control__colors [aria-pressed=true], .room-control__sounds [aria-pressed=true] { @apply bg-white/15; box-shadow: inset 0 0 0 2px #fff; }
/* Two lines always, so that nothing moves under a finger when the words change. */
.room-control__words { @apply px-1 text-xs leading-tight text-white/75; min-height: 2.5em; overflow-wrap: anywhere; }
.room-control [aria-disabled=true] { @apply opacity-40; }
@media (orientation: landscape) and (max-height: 500px) {
  .room-control { @apply max-w-none px-1; }
  .room-control__panel { @apply gap-1 p-1; }
  .room-control__row { @apply gap-1; }
  .room-control__switch, .room-control__level button { min-height: 44px; height: 44px; }
  .room-control__sounds button { flex-basis: 30%; }
}
</style>

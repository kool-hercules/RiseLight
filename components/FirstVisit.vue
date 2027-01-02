<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { Settings } from '../types'
import type { Override } from '../utils/routine'
import { BEDROOM_ART, BEDROOM_SIZES } from '../utils/bedroomArt'
import TonightTimes, { type Times } from './TonightTimes.vue'

// The first screen somebody new sees, in a browser: the light is on, whatever
// the time. A picture of story time, not the routine, and nothing is saved
// before they say so.

defineProps<{ settings: Settings; currentTime?: Date; override?: Override | null }>()
const emit = defineEmits<{ save: [times: Times]; help: []; off: []; unattended: [] }>()

/** Nobody has touched it: perhaps an iPad that lost everything it knew, in a dark room. */
const UNTOUCHED_MS = 10 * 60_000
let timer: ReturnType<typeof setTimeout> | null = null
const touched = (): void => {
  if (timer) clearTimeout(timer)
  timer = null
}
onMounted(() => {
  timer = setTimeout(() => emit('unattended'), UNTOUCHED_MS)
  window.addEventListener('pointerdown', touched, true)
  window.addEventListener('keydown', touched, true)
})
onBeforeUnmount(() => {
  touched()
  window.removeEventListener('pointerdown', touched, true)
  window.removeEventListener('keydown', touched, true)
})

const editing = ref(false)
const setTimes = ref<HTMLButtonElement | null>(null)
const back = async (): Promise<void> => {
  editing.value = false
  await nextTick()
  setTimes.value?.focus({ preventScroll: true })
}
</script>

<template>
  <div class="first" data-testid="first-visit">
    <TonightTimes v-if="editing" :settings="settings" :current-time="currentTime" :override="override" @save="times => emit('save', times)" @back="back" />
    <main v-else class="first__page">
      <img class="first__picture" :srcset="BEDROOM_ART.bedtime" :sizes="BEDROOM_SIZES" alt="A bunny sits in bed and reads a book by a warm lamp." fetchpriority="high" draggable="false">
      <div class="first__words">
        <h1 class="first__title">Your night light is on</h1>
        <p class="first__text">A warm light for story time.</p>
        <div class="first__actions">
          <button ref="setTimes" class="first__main" @click="editing = true">Set tonight’s times</button>
          <button class="first__other" @click="emit('help')">How it works</button>
        </div>
        <p class="first__note">Story time preview · Sound off <button class="first__off" @click="emit('off')">Turn off</button></p>
      </div>
    </main>
  </div>
</template>

<style scoped>
/* The glow needs no file, so the light is there before the picture is. */
.first {
  @apply absolute inset-0 overflow-y-auto text-[#fff3e2];
  z-index: 30;
  background: radial-gradient(circle at 50% 38%, #8a5420 0%, #3d2410 42%, #120c0a 78%, #05070d 100%) #05070d;
}
.first__page {
  @apply flex flex-col items-center justify-center;
  min-height: 100%;
  gap: clamp(1rem, 3vh, 2rem);
  padding: max(1rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) max(1rem, env(safe-area-inset-bottom)) max(1rem, env(safe-area-inset-left));
}
/* All of it shows, in its own colours, and no words lie on it. */
.first__picture {
  @apply block shrink-0;
  width: min(100%, 40rem, 56vh);
  width: min(100%, 40rem, 56dvh);
  aspect-ratio: 1;
  border-radius: clamp(1.25rem, 4vmin, 2.25rem);
  background: #f6d9a4;
  box-shadow: 0 0 clamp(3rem, 14vmin, 9rem) rgb(255 179 71 / .5);
}
.first__words { @apply text-center; max-width: 26rem; overflow-wrap: anywhere; }
.first__title { @apply font-semibold; font-size: 1.625rem; line-height: 1.2; text-wrap: balance; font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif; }
.first__text { @apply mt-1; font-size: 1.0625rem; }
.first__actions { @apply mt-5 flex flex-wrap justify-center gap-3; }
.first__main, .first__other { @apply rounded-2xl font-semibold transition-colors; padding-inline: min(1.25rem, 3vw); min-height: 48px; }
.first__main { @apply bg-[#ffe6c7] text-[#27180e] hover:bg-white; }
.first__other { @apply border border-[#ffe6c7]/50 hover:bg-white/10; }
.first__note { @apply mt-3 text-sm text-[#fff3e2]/80; }
.first__off { @apply px-2 text-[#fff3e2] underline underline-offset-4; min-height: 44px; }
@media (min-width: 64rem) { .first__title { font-size: 2rem; } }
/* On its side: the picture beside the words. */
@media (orientation: landscape) {
  .first { background-position: 0 0; }
  .first__page { @apply flex-row; gap: clamp(1.5rem, 6vw, 5rem); }
  /* With large text the words are taller than the screen: the picture stays whole beside them. */
  .first { --picture: min(46vw, 40rem, 84vh); --middle: 50vh; }
  @supports (height: 1dvh) { .first { --picture: min(46vw, 40rem, 84dvh); --middle: 50dvh; } }
  .first__picture { @apply sticky self-start; width: var(--picture); top: calc(var(--middle) - var(--picture) / 2); }
  .first__words { @apply min-w-0 text-left; flex: 0 1 26rem; }
  .first__actions { @apply justify-start; }
}
</style>

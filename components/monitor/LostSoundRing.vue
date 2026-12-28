<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue'
import { useLostSoundRing } from '../../composables/useLostSoundRing'

// Whether this device rings for a lost sound, always in sight: off unless
// someone turned it on here, and never on a nursery. In the iPhone app only for
// builds that have the setting.
const props = defineProps<{
  /** iPhone app: it can notify, and does the ringing itself. */
  inApp?: boolean
}>()
const LOOK_EVERY_MS = 5_000
const { ring: rings, quiet, kept, sample, news, dismissNews, setRing, recheck } = useLostSoundRing()
const look = (): void => { void recheck().catch(() => undefined) }
look()
const timer = setInterval(look, LOOK_EVERY_MS)
onBeforeUnmount(() => clearInterval(timer))
const said = computed(() => {
  if (!rings.value) return props.inApp ? null : 'This page can’t notify you if the sound is lost. If you’ll be asleep, turn the ring on.'
  if (sample.value === 'played') return 'Did you hear three beeps? If not, turn up the volume. The alarm gets louder.'
  if (sample.value === 'blocked') return 'The test beeps couldn’t play. Turn the ring off and on to try again.'
  return null
})
</script>

<template>
  <div class="lost-ring" data-testid="lost-sound-ring">
    <p v-if="quiet === 'nursery'" role="status">No alarm rings here: this device is a nursery. Watch from another device.</p>
    <template v-else>
      <p v-if="news" class="lost-ring__news" data-testid="ring-news">New: a lost sound no longer rings by itself. <button @click="dismissNews">OK</button></p>
      <p v-if="said" role="status">{{ said }}</p>
      <button class="lost-ring__switch" role="switch" :aria-checked="rings" @click="setRing(!rings)">
        <span>Ring if the sound stays gone for 2 minutes</span> <strong>{{ rings ? 'On' : 'Off' }}</strong>
      </button>
      <p v-if="!kept" role="alert">This browser couldn’t save that, so it holds only until you close this page.</p>
    </template>
  </div>
</template>

<style scoped>
.lost-ring { @apply order-first basis-full mx-auto flex w-full max-w-md flex-col items-center gap-1 rounded-xl bg-black/45 px-3 py-1.5 text-center text-xs text-white; }
.lost-ring__news { @apply text-amber-300; }
.lost-ring__news button { @apply min-h-[2.75rem] min-w-[2.75rem] font-semibold underline; touch-action: manipulation; }
.lost-ring__switch { @apply flex min-h-[2.75rem] w-full items-center justify-between gap-3 rounded-2xl bg-white/15 px-4 py-1.5 text-left text-sm; touch-action: manipulation; }
.lost-ring__switch[aria-checked='true'] { @apply bg-blue-600; }
.lost-ring button:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
</style>

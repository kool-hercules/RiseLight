<script setup lang="ts">
import { computed } from 'vue'
import type { SoundHold } from '../../utils/soundHold'

// Next to the picture, never over it: the browser plays nothing until somebody
// taps, and a moving picture looks as if all were well. The same tap lets the
// alarm sound.
const props = defineProps<{
  /** The parent wants to hear the room, and doesn't. */
  sound: boolean
  /** The alarm couldn't ring now. */
  alarm: boolean
  /** It is due, so the tap will sound it. */
  rings?: boolean
  /** It may ring, but this device plays nothing of the room, so perhaps the ring neither. */
  mayNotRing?: boolean
  /** It did play, and something took it away. The page asks for it back by itself. */
  hold?: SoundHold | null
  /** The only room it is about, when another one plays on. */
  room?: string | null
  /** The screen may turn off too. The same tap asks the browser to keep it on. */
  sleepy?: boolean
}>()
defineEmits<{ tap: [] }>()
const lost = computed(() => {
  const { hold, sound, alarm, rings, room, mayNotRing } = props
  if (!hold) return null
  const from = room ? ` from ${room}` : ''
  const cannot = [sound && (hold.again && !hold.broken ? `You may miss sounds${from}` : `You hear nothing${from} now`), alarm || rings ? 'the alarm can’t ring' : mayNotRing && 'you may not hear the alarm'].filter(Boolean).join(', and ')
  return {
    title: hold.broken ? `This device can’t play the sound${from}` : hold.again ? `The sound${from} keeps stopping` : hold.taken ? 'Another app or a call is using this device’s sound' : `The sound${from} stopped on this device`,
    detail: `${cannot.charAt(0).toUpperCase()}${cannot.slice(1)}. ${hold.tap ? 'Tap to try again.' : 'Getting it back…'}${
      hold.broken ? ' If that doesn’t help, reload the page or listen on another device.' : hold.tap || hold.again ? ' If the RiseLight app or another page is open here too, close it.' : ''}`
  }
})
</script>

<template>
  <button class="tap-to-listen" :class="{ 'tap-to-listen--start': sound && !lost }" data-testid="tap-to-listen" @click="$emit('tap')">
    <span v-if="lost" role="alert" data-testid="sound-taken">
      <span class="tap-to-listen__title">{{ lost.title }}</span>
      <span class="tap-to-listen__detail">{{ lost.detail }}</span>
      <span v-if="sleepy" class="tap-to-listen__detail tap-to-listen__sleepy">This screen may turn off.</span>
    </span>
    <span v-else role="alert">
      <span class="tap-to-listen__title">{{ sound ? 'Start listening' : rings ? 'Tap to sound the alarm' : 'The alarm can’t ring yet. Tap to turn it on' }}</span>
      <span v-if="sound" class="tap-to-listen__detail">You hear nothing until you tap{{ rings ? '. The alarm will then sound' : alarm ? ', and the alarm can’t ring' : '' }}.</span>
      <span v-if="sleepy" class="tap-to-listen__detail tap-to-listen__sleepy">This screen may turn off.</span>
    </span>
  </button>
</template>

<style scoped>
.tap-to-listen { @apply block w-full max-w-md shrink-0 rounded-2xl bg-amber-400 px-4 py-3 text-center text-gray-900; touch-action: manipulation; animation: tap-to-listen .2s .4s both; }
.tap-to-listen__title { @apply block text-xl font-bold leading-tight; }
.tap-to-listen__detail { @apply mt-0.5 block text-sm font-medium; }
/* The one thing to do on the page. */
.tap-to-listen--start { @apply py-5; }
.tap-to-listen--start .tap-to-listen__title { @apply text-3xl; }
.tap-to-listen:focus-visible { outline: 4px solid #fff; outline-offset: -6px; }
/* Upright it has a line of its own, at the foot (WatchNotices.vue). */
.tap-to-listen__sleepy { display: none; }
@media (orientation: landscape) and (max-height: 500px) {
  .tap-to-listen { @apply max-w-none rounded-xl px-3 py-1; min-height: 44px; }
  .tap-to-listen--start .tap-to-listen__title { @apply text-xl; }
  /* Its words after one another, on one line where they fit. */
  .tap-to-listen__title { @apply inline text-base; }
  .tap-to-listen__detail { @apply ml-1.5 mt-0 inline text-xs; }
  .tap-to-listen .tap-to-listen__sleepy { display: inline; }
}
/* Where sound is allowed it starts within this: no flash of a warning. */
@keyframes tap-to-listen { from { opacity: 0; } to { opacity: 1; } }
/* As in WatchNotices.vue. */
@media (max-width: 340px) { .tap-to-listen--start { @apply py-3; } }
@media (max-width: 340px), (orientation: landscape) and (max-height: 360px) { .tap-to-listen .tap-to-listen__title { font-size: min(1.25rem, 20px); } .tap-to-listen__detail { font-size: min(.875rem, 15px); line-height: 1.25; } }
</style>

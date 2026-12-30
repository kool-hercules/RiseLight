<script setup lang="ts">
// Next to the picture, never over it: the browser plays nothing until somebody
// taps, and a moving picture looks as if all were well. The same tap lets the
// alarm sound.
defineProps<{
  /** The parent wants to hear the room, and doesn't. */
  sound: boolean
  /** The alarm couldn't ring now. */
  alarm: boolean
  /** It is due, so the tap will sound it. */
  rings?: boolean
  /** One tap turns on two rooms. */
  both?: boolean
  /** The screen may turn off too. The same tap asks the browser to keep it on. */
  sleepy?: boolean
}>()
defineEmits<{ tap: [] }>()
</script>

<template>
  <button class="tap-to-listen" data-testid="tap-to-listen" @click="$emit('tap')">
    <span role="alert">
      <span class="tap-to-listen__title">{{ sound ? both ? 'Tap to listen to both rooms' : 'Tap to listen' : rings ? 'Tap to sound the alarm' : 'The alarm can’t ring yet. Tap to turn it on' }}</span>
      <span v-if="sound" class="tap-to-listen__detail">You hear nothing until you tap{{ rings ? '. The alarm will then sound' : alarm ? ', and the alarm can’t ring' : '' }}.</span>
      <span v-if="sleepy" class="tap-to-listen__detail tap-to-listen__sleepy">This screen may turn off.</span>
    </span>
  </button>
</template>

<style scoped>
.tap-to-listen { @apply block w-full max-w-md shrink-0 rounded-2xl bg-amber-400 px-4 py-3 text-center text-gray-900; touch-action: manipulation; animation: tap-to-listen .2s .4s both; }
.tap-to-listen__title { @apply block text-xl font-bold leading-tight; }
.tap-to-listen__detail { @apply mt-0.5 block text-sm font-medium; }
.tap-to-listen:focus-visible { outline: 4px solid #fff; outline-offset: -6px; }
/* Upright it has a line of its own, at the foot (WatchNotices.vue). */
.tap-to-listen__sleepy { display: none; }
@media (orientation: landscape) and (max-height: 500px) {
  .tap-to-listen { @apply max-w-none rounded-xl px-3 py-1; min-height: 44px; }
  /* Its words after one another, on one line where they fit. */
  .tap-to-listen__title { @apply inline text-base; }
  .tap-to-listen__detail { @apply ml-1.5 mt-0 inline text-xs; }
  .tap-to-listen .tap-to-listen__sleepy { display: inline; }
}
/* Where sound is allowed it starts within this: no flash of a warning. */
@keyframes tap-to-listen { from { opacity: 0; } to { opacity: 1; } }
/* As in WatchNotices.vue. */
@media (max-width: 340px), (orientation: landscape) and (max-height: 360px) { .tap-to-listen__title { font-size: min(1.25rem, 20px); } .tap-to-listen__detail { font-size: min(.875rem, 15px); line-height: 1.25; } }
</style>

<script setup lang="ts">
// Next to the picture, never over it: the browser plays nothing until somebody
// taps, and a moving picture looks as if all were well. The same tap lets the
// alarm sound.
defineProps<{
  /** The parent wants to hear the room, and doesn't. */
  sound: boolean
  /** The alarm couldn't ring now. */
  alarm: boolean
  /** One tap turns on two rooms. */
  both?: boolean
}>()
defineEmits<{ tap: [] }>()
</script>

<template>
  <button class="tap-to-listen" data-testid="tap-to-listen" @click="$emit('tap')">
    <span role="alert">
      <span class="tap-to-listen__title">{{ sound ? both ? 'Tap to listen to both rooms' : 'Tap to listen' : 'The alarm can’t ring yet. Tap to turn it on' }}</span>
      <span v-if="sound" class="tap-to-listen__detail">You hear nothing until you tap{{ alarm ? ', and the alarm can’t ring' : '' }}.</span>
    </span>
  </button>
</template>

<style scoped>
.tap-to-listen { @apply block w-full max-w-md shrink-0 rounded-2xl bg-amber-400 px-4 py-3 text-center text-gray-900; touch-action: manipulation; animation: tap-to-listen .2s .4s both; }
.tap-to-listen__title { @apply block text-xl font-bold leading-tight; }
.tap-to-listen__detail { @apply mt-0.5 block text-sm font-medium; }
.tap-to-listen:focus-visible { outline: 4px solid #fff; outline-offset: -6px; }
@media (orientation: landscape) and (max-height: 500px) {
  .tap-to-listen { @apply max-w-2xl py-1.5; }
  .tap-to-listen__detail { @apply mt-0; }
}
/* Where sound is allowed it starts within this: no flash of a warning. */
@keyframes tap-to-listen { from { opacity: 0; } to { opacity: 1; } }
/* As in WatchNotices.vue. */
@media (max-width: 340px), (orientation: landscape) and (max-height: 360px) { .tap-to-listen__title { font-size: min(1.25rem, 20px); } .tap-to-listen__detail { font-size: min(.875rem, 15px); line-height: 1.25; } }
</style>

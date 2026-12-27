<script setup lang="ts">
// Over the picture, as large as it can be: the browser plays nothing until
// somebody taps, and a moving picture looks as if all were well. The same tap
// lets the alarm sound.
defineProps<{
  /** The parent wants to hear the room, and doesn't. */
  sound: boolean
  /** The alarm couldn't ring now. */
  alarm: boolean
}>()
defineEmits<{ tap: [] }>()
</script>

<template>
  <button class="tap-to-listen" data-testid="tap-to-listen" @click="$emit('tap')">
    <span role="alert">
      <span class="tap-to-listen__title">{{ sound ? 'No sound yet. Tap to listen' : 'The alarm can’t ring yet. Tap to turn it on' }}</span>
      <span v-if="sound && alarm" class="tap-to-listen__detail">Until you tap, the alarm can’t ring either.</span>
    </span>
  </button>
</template>

<style scoped>
.tap-to-listen { @apply absolute inset-0 z-[5] flex w-full items-center justify-center bg-black/55 px-5; touch-action: manipulation; animation: tap-to-listen .2s .4s both; }
.tap-to-listen > span { @apply block w-full max-w-sm rounded-3xl bg-amber-400 px-5 py-6 text-center text-gray-900 shadow-2xl; }
.tap-to-listen__title { @apply block text-2xl font-bold leading-tight; }
.tap-to-listen__detail { @apply mt-2 block text-base font-semibold; }
.tap-to-listen:focus-visible > span { outline: 4px solid #fff; outline-offset: 4px; }
/* Where sound is allowed it starts within this: no flash of a warning. */
@keyframes tap-to-listen { from { opacity: 0; } to { opacity: 1; } }
</style>

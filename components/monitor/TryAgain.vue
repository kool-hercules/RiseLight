<script setup lang="ts">
// iPhone app: the sound couldn't start at all. It is tried again by itself, but
// up to 30 seconds apart, and whoever stands there needn't wait for that.
defineEmits<{ tap: [] }>()
</script>

<template>
  <button class="try-again" data-testid="try-again" aria-label="Try again to start the sound" @click="$emit('tap')">Try again</button>
</template>

<style scoped>
.try-again { @apply min-h-[2.75rem] w-full max-w-md shrink-0 rounded-2xl bg-amber-400 px-4 text-lg font-bold text-gray-900; order: 1; touch-action: manipulation; }
.try-again:focus-visible { outline: 4px solid #fff; outline-offset: -6px; }
@media (orientation: landscape) and (max-height: 500px) { .try-again { @apply max-w-none rounded-xl text-base; } }
</style>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useWatchPlaces } from '../../composables/useWatchPlaces'

// A sheet over the watching page, but never over a warning of lost sound.
defineProps<{ title: string }>()
const emit = defineEmits<{ close: [] }>()
const { sheets } = useWatchPlaces()
const heading = ref<HTMLElement | null>(null)
onMounted(() => heading.value?.focus({ preventScroll: true }))
</script>

<template>
  <Teleport :to="sheets ?? 'body'" :disabled="!sheets">
    <div class="watch-sheet" @click.self="emit('close')" @keydown.esc="emit('close')">
      <section class="watch-sheet__card" role="dialog" :aria-label="title">
        <header class="watch-sheet__head">
          <h2 ref="heading" tabindex="-1">{{ title }}</h2>
          <button @click="emit('close')">Done</button>
        </header>
        <slot />
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.watch-sheet { @apply absolute inset-0 z-20 flex flex-col justify-end bg-black/60 pt-8; }
.watch-sheet__card { @apply mx-auto flex min-h-0 w-full max-w-md flex-col gap-2 overflow-y-auto rounded-t-3xl bg-[#111827] px-4 text-sm text-white; padding-bottom: max(1rem, env(safe-area-inset-bottom)); }
.watch-sheet__head { @apply sticky top-0 z-[1] flex items-center justify-between bg-[#111827] pt-3; }
.watch-sheet__head h2 { @apply text-lg font-semibold outline-none; }
.watch-sheet__head button { @apply min-h-[2.75rem] min-w-[2.75rem] font-semibold text-blue-300; }
@media (orientation: landscape) and (max-height: 500px) { .watch-sheet { @apply pt-0; } }
</style>

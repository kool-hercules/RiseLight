<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useWatchPlaces } from '../../composables/useWatchPlaces'

// A sheet over the watching page, but never over a warning of lost sound. While
// it is open the keyboard stays in it, and afterwards goes back to what opened it.
const props = defineProps<{ title: string; /** Where to go back to if what opened it is gone. */ opener?: HTMLElement | null }>()
const emit = defineEmits<{ close: [] }>()
const { sheets, alerts, opener } = useWatchPlaces()
const card = ref<HTMLElement | null>(null)
const heading = ref<HTMLElement | null>(null)

// What lies under the sheet is out of reach, for VoiceOver too. Not the alerts
// above it: a ring that starts now has its Stop there.
let behind: Element | null = null
onMounted(() => {
  behind = sheets.value?.querySelector('.watch__view') ?? null
  behind?.toggleAttribute('inert', true)
  heading.value?.focus({ preventScroll: true })
  document.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => {
  // Another one may have opened already.
  if (document.querySelectorAll('.watch-sheet').length < 2) behind?.toggleAttribute('inert', false)
  document.removeEventListener('keydown', onKey)
  const fallback = props.opener
  // After the page has settled: another sheet or panel may be opening instead.
  setTimeout(() => {
    if (document.querySelector('.watch-sheet') || (document.activeElement && document.activeElement !== document.body)) return
    const back = opener.value?.isConnected ? opener.value : fallback
    if (back?.isConnected) back.focus({ preventScroll: true })
  })
})
const onKey = (event: KeyboardEvent): void => {
  if (event.key === 'Escape') return emit('close')
  if (event.key !== 'Tab') return
  // Every step by hand: Safari's own Tab passes over buttons, and so out of the sheet.
  event.preventDefault()
  const stops = [alerts.value, card.value].flatMap(place => [...place?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input, select, textarea') ?? []])
  const at = stops.indexOf(document.activeElement as HTMLElement)
  stops.at(event.shiftKey ? Math.max(at, 0) - 1 : (at + 1) % stops.length)?.focus()
}
</script>

<template>
  <Teleport :to="sheets ?? 'body'" :disabled="!sheets">
    <div class="watch-sheet" @click.self="emit('close')">
      <section ref="card" class="watch-sheet__card" role="dialog" :aria-label="title">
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

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { LOCKED_WORDS, type LockedPhone } from '../../utils/lockedPhone'

// Almost black for the night, over the page but under its warnings, which have a
// place of their own above it (useWatchPlaces.ts) and so stay as bright as ever.
// The page goes on as before. Any tap brings it back (pages/monitor.vue).
const props = defineProps<{
  /** What is heard now. */
  status: string
  /** Every room the parent wants to hear is heard. If not, that is said brightly. */
  well: boolean
  /** The phone has really agreed to keep the screen on. */
  held: boolean
  /** It hasn't. */
  maySleep: boolean
  locked: LockedPhone
}>()
const emit = defineEmits<{ back: [] }>()
const words = computed(() => LOCKED_WORDS[props.locked])
const back = ref<HTMLElement | null>(null)
const onKey = (event: KeyboardEvent): void => {
  if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return
  event.preventDefault()
  emit('back')
}
onMounted(() => {
  back.value?.focus({ preventScroll: true })
  document.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => document.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="dim" data-testid="dim">
    <p v-if="maySleep" class="dim__warning" data-testid="dim-may-sleep" role="alert">{{ words.sleepy }}</p>
    <p class="dim__status" :class="{ 'dim__status--bright': !well }" data-testid="dim-status" role="status">{{ status }}</p>
    <p v-if="held">{{ words.dark }}</p>
    <button ref="back" class="dim__back">Tap to bring the screen back</button>
  </div>
</template>

<style scoped>
/* Not quite opaque: a browser may stop a video that nothing shows, and then it would count as frozen. */
.dim { @apply absolute inset-0 flex flex-col items-center gap-2 overflow-y-auto px-6 text-center text-xs; z-index: 15; background: rgb(0 0 0 / .985); color: #5b6270; overflow-wrap: anywhere; touch-action: manipulation; }
/* In the middle, or from the top where the warnings above leave little room. */
.dim > :first-child { margin-top: auto; }
.dim > :last-child { margin-bottom: auto; }
.dim__status--bright { @apply text-base font-semibold text-white; }
.dim__warning { @apply sticky top-0 w-full max-w-md shrink-0 rounded-xl bg-amber-400 px-3 py-1.5 text-sm font-semibold leading-tight text-gray-900; }
.dim__back { @apply min-h-[2.75rem] px-4; }
.dim__back:focus { outline: none; }
.dim__back:focus-visible { outline: 1px solid #3b404b; }
/* As in WatchNotices.vue. */
@media (max-width: 340px), (orientation: landscape) and (max-height: 380px) { .dim__warning { @apply py-1; font-size: min(.875rem, 14px); } }
</style>

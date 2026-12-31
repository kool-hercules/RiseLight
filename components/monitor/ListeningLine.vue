<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useWatchPlaces } from '../../composables/useWatchPlaces'
import { LEVEL_MISSES, levelOf } from '../../utils/soundLevel'

// What the Start listening button becomes: one quiet line that says sound is
// heard here, with a level that only what really arrives can move.
const props = defineProps<{
  /** What is heard. Null while nothing is. */
  words: string | null
  /** Said instead: every room here is muted. */
  muted: boolean
  /** The loudest just now (1 is full scale); null while nothing plays. */
  level: () => Promise<number | null> | number | null
  /** iPhone app: its page says a room is heard during a call too, but it gives no level then. */
  needsLevel?: boolean
}>()
const LOOK_EVERY_MS = 160
const BARS = 5
/** How high a bar stands for a peak, as it is drawn: what looks the same is the same. */
const heightOf = (peak: number | null): string => (.15 + .85 * (peak === null ? 0 : levelOf(peak))).toFixed(2)
const flat = (): string[] => Array<string>(BARS).fill(heightOf(null))
const { dimmed } = useWatchPlaces()
// Behind another tab or on a locked phone nobody sees it.
const seen = ref(document.visibilityState !== 'hidden')
const noteSeen = (): void => { seen.value = document.visibilityState !== 'hidden' }
document.addEventListener('visibilitychange', noteSeen)
const bars = ref(flat())
const measured = ref(false)
const shown = computed(() => props.words !== null && (!props.needsLevel || measured.value))
let timer: ReturnType<typeof setTimeout> | null = null
let misses = 0
/** Bumped to end the looks. */
let turn = 0
const look = async (mine: number): Promise<void> => {
  let peak: number | null = null
  try { peak = await props.level() } catch { /* Nothing to show, then. */ }
  if (mine !== turn) return
  misses = peak === null ? misses + 1 : 0
  if (peak !== null) measured.value = true
  else if (misses >= LEVEL_MISSES) measured.value = false
  const next = [...bars.value.slice(1), heightOf(peak)]
  if (next.join() !== bars.value.join()) bars.value = next
  timer = setTimeout(() => { void look(mine) }, LOOK_EVERY_MS)
}
const stop = (): void => {
  turn++
  if (timer) clearTimeout(timer)
  timer = null
}
watch([() => props.words !== null && !dimmed.value, seen], ([wanted, isSeen]) => {
  stop()
  bars.value = flat()
  misses = 0
  // Seen again, the app has to give a level first: a call may have begun meanwhile.
  if (props.words === null || !isSeen) measured.value = false
  if (wanted && isSeen) void look(turn)
}, { immediate: true })
onBeforeUnmount(() => {
  stop()
  document.removeEventListener('visibilitychange', noteSeen)
})
</script>

<template>
  <p v-if="shown || muted" class="listening-line" role="status" data-testid="listening">
    <span v-if="shown" class="listening-line__level" aria-hidden="true" data-testid="level"><i v-for="(bar, at) in bars" :key="at" :style="{ transform: `scaleY(${bar})` }" /></span>
    <span class="listening-line__words">{{ shown ? words : 'Muted. You hear nothing.' }}</span>
  </p>
</template>

<style scoped>
/* First on the page, where the button was. */
.listening-line { @apply flex w-full shrink-0 items-center justify-center gap-2 px-3 pt-1 text-xs leading-tight text-white/75; order: -1; grid-area: listening; }
.listening-line__words { @apply min-w-0 truncate; }
.listening-line__level { @apply flex h-3 shrink-0 items-center gap-0.5; }
.listening-line__level i { @apply block h-full w-0.5 rounded-full bg-green-400; transition: transform .16s linear; }
@media (prefers-reduced-motion: reduce) { .listening-line__level i { transition: none; } }
@media (orientation: landscape) and (max-height: 500px) { .listening-line { @apply justify-start px-2 pt-0.5; } }
</style>

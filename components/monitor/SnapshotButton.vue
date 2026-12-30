<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { useMonitorViewer } from '../../composables/useMonitorViewer'
import { useWatchPlaces } from '../../composables/useWatchPlaces'
import { canSavePictures } from '../../utils/savePicture'

// Beside a room's sound button: saves its picture to this phone. The picture is
// never made smaller for it: where it doesn't fit in the line that is there, it
// stands under ••• instead.
const props = defineProps<{ viewer: ReturnType<typeof useMonitorViewer>; name: string }>()
const emit = defineEmits<{ save: [] }>()
const { more, snapshots } = useWatchPlaces()
const offered = canSavePictures()
const shown = computed(() => offered && props.viewer.videoAvailable.value)
/** Never an old picture as if it were of now. While the connection is lost the last one still stands there. */
const fresh = computed(() => props.viewer.state.value === 'connected' && ['moving', 'unchecked'].includes(props.viewer.picture.value))

const button = ref<HTMLElement | null>(null)
const fits = ref(true)
/** Longer words in the line push the button out at once, and shorter ones bring it back only once they stay: it shouldn't come and go. */
const BACK_AFTER_MS = 5_000
let measured = ''
let backTimer: ReturnType<typeof setTimeout> | null = null
const measure = (settled = false): void => {
  const own = button.value, strip = own?.parentElement
  if (!own || !strip?.clientWidth) return
  const now = [strip.clientWidth, getComputedStyle(strip).fontSize, props.name].join()
  if (backTimer) clearTimeout(backTimer)
  if (now === measured && !fits.value && !settled) {
    backTimer = setTimeout(() => measure(true), BACK_AFTER_MS)
    return
  }
  measured = now
  const look = () => ({ height: strip.offsetHeight, cut: [...strip.querySelectorAll('p')].filter(words => words.scrollWidth > words.clientWidth).length })
  const before = own.style.display
  own.style.display = 'none'
  const without = look()
  own.style.display = ''
  const beside = look()
  own.style.display = before
  fits.value = beside.height <= without.height && beside.cut <= without.cut
}
let sizes: ResizeObserver | null = null
let words: MutationObserver | null = null
const stop = (): void => {
  if (backTimer) clearTimeout(backTimer)
  sizes?.disconnect()
  words?.disconnect()
}
watch(button, element => {
  stop()
  const strip = element?.parentElement
  if (!strip) return
  measure(true)
  words = new MutationObserver(() => measure())
  words.observe(strip, { subtree: true, childList: true, characterData: true })
  if (typeof ResizeObserver === 'undefined') return
  sizes = new ResizeObserver(() => measure())
  sizes.observe(strip)
}, { flush: 'post' })

/** The keyboard goes on where the button went. Not to its neighbour, which would mute the room. */
const passFocus = (): void => { if (button.value && document.activeElement === button.value) more.value?.focus({ preventScroll: true }) }
watch(() => shown.value && fits.value, there => { if (!there) passFocus() })

const id = Symbol('snapshot')
watch([shown, fits, fresh, () => props.name], () => {
  if (shown.value) snapshots.set(id, { name: props.name, fits: fits.value, fresh: fresh.value, save: () => emit('save') })
  else snapshots.delete(id)
}, { immediate: true })
onBeforeUnmount(() => {
  passFocus()
  stop()
  snapshots.delete(id)
})
</script>

<template>
  <button v-if="shown" v-show="fits" ref="button" class="snapshot" :disabled="!fresh" :aria-label="`Save a picture of ${name}`" @click="$emit('save')">
    <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2.5 6.5h3.2l1.3-2h6l1.3 2h3.2v9.5h-15z" /><circle cx="10" cy="11" r="2.8" /></svg>
  </button>
</template>

<style scoped>
.snapshot { @apply relative flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-full bg-white/10 text-white/85; touch-action: manipulation; }
.snapshot:disabled { @apply opacity-40; }
.snapshot svg { @apply h-5 w-5; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linejoin: round; }
/* As the sound button in RoomStrip.vue: seen small, and still easy to hit. */
@media (orientation: landscape) and (max-height: 500px) {
  .snapshot { height: 1.75rem; width: 2.25rem; }
  .snapshot::after { content: ''; @apply absolute inset-x-0; inset-block: calc((1.75rem - 44px) / 2); }
  .snapshot svg { @apply h-4 w-4; }
}
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { useMonitorViewer } from '../../composables/useMonitorViewer'
import { nightViewCurveOf } from '../../composables/useNightView'
import { usePictureZoom } from '../../composables/usePictureZoom'
import { useWatchPlaces } from '../../composables/useWatchPlaces'
import { openPictureWindow } from '../../utils/pictureWindow'
import { SAVE_WORDS, savePicture } from '../../utils/savePicture'

// One room's picture with nothing over it, except the way out when it is stuck,
// how far it is zoomed, and for a moment whether it was saved. A tap enlarges it,
// and the next one goes back; two taps or two fingers zoom.
const props = defineProps<{
  viewer: ReturnType<typeof useMonitorViewer>
  name: string
  large: boolean
  filter?: string
}>()
const emit = defineEmits<{ resize: [] }>()

// The picture's own shape, so the element is exactly as big as the picture and
// LiveKit is never asked for more than is shown.
const video = ref<HTMLVideoElement | null>(null)
const ratio = ref(16 / 9)
const onPictureSize = (): void => {
  if (video.value?.videoWidth && video.value.videoHeight) ratio.value = video.value.videoWidth / video.value.videoHeight
}
const frame = ref<HTMLElement | null>(null)
const { dimmed, windows } = useWatchPlaces()
const zoom = usePictureZoom({ frame, ratio, large: () => props.large, unseen: () => dimmed.value, tap: () => emit('resize') })
watch(() => props.viewer.nurseryId.value, zoom.reset)
// Old, or never came although the track did. A tap may start it again.
const stuck = computed(() => props.viewer.state.value === 'connected' && ['frozen', 'missing'].includes(props.viewer.picture.value))
const stuckLabel = computed(() => props.viewer.picture.value === 'frozen' ? 'Picture frozen' : 'No picture')
const tap = (event: MouseEvent): void => {
  props.viewer.resumePicture()
  zoom.on.click(event)
}

const windowId = Symbol('window')
watch([() => props.name, () => props.viewer.state.value === 'connected' && props.viewer.videoAvailable.value && props.viewer.picture.value === 'moving'], ([name, ready]) => {
  windows.set(windowId, { name, ready, open: async () => video.value !== null && openPictureWindow(video.value) })
}, { immediate: true })
onBeforeUnmount(() => { windows.delete(windowId) })

const SAID_MS = 6_000
const said = ref<string | null>(null)
let saidTimer: ReturnType<typeof setTimeout> | null = null
const say = (words: string | null): void => {
  if (saidTimer) clearTimeout(saidTimer)
  said.value = words
  if (words) saidTimer = setTimeout(() => { said.value = null }, SAID_MS)
}
watch(() => props.viewer.nurseryId.value, () => say(null))
onBeforeUnmount(() => say(null))
/** A second tap within this belongs to the first. Longer would lock the button: a share sheet doesn't always say that it was closed. */
const ONE_TAP_MS = 1_000
let tapped = -ONE_TAP_MS
/**
 * Straight from a tap. The whole picture, also when it is zoomed: Photos can cut
 * it to the same part later, while what was left out could never be had back.
 */
const save = async (): Promise<void> => {
  if (!video.value || performance.now() - tapped < ONE_TAP_MS) return
  tapped = performance.now()
  const room = props.viewer.nurseryId.value
  const part = zoom.zoomed.value
  const outcome = await savePicture(video.value, nightViewCurveOf(props.filter))
  if (props.viewer.nurseryId.value !== room) return
  say(SAVE_WORDS[outcome] + (part && ['saved', 'shared', 'downloaded'].includes(outcome) ? ' (the whole picture)' : ''))
}
defineExpose({ save })
</script>

<template>
  <div class="room-picture" :class="{ 'room-picture--large': large }" :style="{ '--ratio': ratio }">
    <button class="room-picture__tap" :aria-label="large ? `Make ${name} smaller` : `Enlarge ${name}`" :aria-expanded="large"
      :style="{ touchAction: zoom.touch.value }"
      @click="tap" @pointerdown="zoom.on.pointerdown" @pointermove="zoom.on.pointermove" @pointerup="zoom.on.pointerup" @pointercancel="zoom.on.pointercancel">
      <span ref="frame" class="room-picture__frame">
        <video
          :ref="element => { video = element as HTMLVideoElement | null; viewer.setVideoElement(video) }"
          class="room-picture__video"
          :class="{ 'room-picture__video--stuck': stuck, 'room-picture__video--glides': zoom.glides.value }"
          :style="[zoom.style.value, { filter }]"
          :data-unseen="dimmed || undefined"
          autoplay
          playsinline
          muted
          @loadedmetadata="onPictureSize"
          @resize="onPictureSize"
        />
      </span>
    </button>
    <span v-if="zoom.zoomed.value" class="room-picture__zoom" data-testid="zoomed">{{ zoom.scale.value.toFixed(1) }}×</span>
    <p v-if="said" class="room-picture__said" role="status" data-testid="picture-said">{{ said }}</p>
    <button v-if="stuck" class="room-picture__retry" :aria-label="`${name}: ${stuckLabel}. Try again`" @click="viewer.retryPicture">{{ stuckLabel }}. <u>Try again</u></button>
  </div>
</template>

<style scoped>
.room-picture { @apply relative w-full bg-black; }
.room-picture__tap { @apply absolute inset-0 h-full w-full select-none; -webkit-touch-callout: none; }
.room-picture__tap:focus-visible { outline: 2px solid #60a5fa; outline-offset: -4px; }
.room-picture__frame { @apply absolute inset-0 overflow-hidden; container-type: size; }
/* The whole picture, as large as fits. */
.room-picture__video { @apply absolute left-1/2 top-1/2 max-w-none; --fit: min(100cqw, 100cqh * var(--ratio)); width: calc(var(--fit) * var(--zoom)); aspect-ratio: var(--ratio); }
/* Enlarged: fills its place, up to twice the size that fits; drag to see the edges. usePictureZoom.ts counts the same way. */
.room-picture--large .room-picture__video { width: calc(min(max(100cqw, 100cqh * var(--ratio)), var(--fit) * 2) * var(--zoom)); }
.room-picture__video--glides { transition: width .2s ease-out, transform .2s ease-out; }
@media (prefers-reduced-motion: reduce) { .room-picture__video--glides { transition: none; } }
.room-picture__zoom { @apply pointer-events-none absolute left-2 top-2 rounded-full bg-black/50 px-2 py-0.5 text-xs text-white/85 tabular-nums; }
.room-picture__said { @apply pointer-events-none absolute inset-x-2 bottom-2 mx-auto w-fit rounded-xl bg-black/80 px-3 py-1.5 text-center text-xs font-medium; }
.room-picture__video--stuck { opacity: .45; }
.room-picture__retry { @apply absolute inset-x-0 bottom-2 mx-auto w-fit max-w-full min-h-[2.75rem] rounded-xl bg-red-600 px-3 text-sm font-semibold; touch-action: manipulation; }
</style>

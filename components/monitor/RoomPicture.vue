<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { useMonitorViewer } from '../../composables/useMonitorViewer'

// One room's picture with nothing over it, except the way out when it is stuck.
// A tap enlarges it, and the next one goes back.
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
// Enlarged, the picture can be wider or taller than its place: start in the middle.
const frame = ref<HTMLElement | null>(null)
watch([() => props.large, ratio], async () => {
  await nextTick()
  const element = frame.value
  if (!element) return
  element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2
  element.scrollTop = (element.scrollHeight - element.clientHeight) / 2
})
// Old, or never came although the track did. A tap may start it again.
const stuck = computed(() => props.viewer.state.value === 'connected' && ['frozen', 'missing'].includes(props.viewer.picture.value))
const stuckLabel = computed(() => props.viewer.picture.value === 'frozen' ? 'Picture frozen' : 'No picture')
const tap = (): void => {
  props.viewer.resumePicture()
  emit('resize')
}
</script>

<template>
  <div class="room-picture" :class="{ 'room-picture--large': large }" :style="{ '--ratio': ratio }">
    <button class="room-picture__tap" :aria-label="large ? `Make ${name} smaller` : `Enlarge ${name}`" :aria-expanded="large" @click="tap">
      <span ref="frame" class="room-picture__frame">
        <video
          :ref="element => { video = element as HTMLVideoElement | null; viewer.setVideoElement(video) }"
          class="room-picture__video"
          :class="{ 'room-picture__video--stuck': stuck }"
          :style="{ filter }"
          autoplay
          playsinline
          muted
          @loadedmetadata="onPictureSize"
          @resize="onPictureSize"
        />
      </span>
    </button>
    <button v-if="stuck" class="room-picture__retry" :aria-label="`${name}: ${stuckLabel}. Try again`" @click="viewer.retryPicture">{{ stuckLabel }}. <u>Try again</u></button>
  </div>
</template>

<style scoped>
.room-picture { @apply relative w-full bg-black; }
.room-picture__tap { @apply absolute inset-0 h-full w-full; touch-action: manipulation; }
.room-picture__tap:focus-visible { outline: 2px solid #60a5fa; outline-offset: -4px; }
.room-picture__frame { @apply absolute inset-0 flex overflow-hidden; container-type: size; }
.room-picture--large .room-picture__frame { @apply overflow-auto; scrollbar-width: none; }
/* The whole picture, as large as fits. */
.room-picture__video { @apply m-auto shrink-0 max-w-none; --fit: min(100cqw, 100cqh * var(--ratio)); width: var(--fit); aspect-ratio: var(--ratio); }
/* Enlarged: fills its place, up to twice the size that fits; drag to see the edges. */
.room-picture--large .room-picture__video { width: min(max(100cqw, 100cqh * var(--ratio)), var(--fit) * 2); }
.room-picture__video--stuck { opacity: .45; }
.room-picture__retry { @apply absolute inset-x-0 bottom-2 mx-auto w-fit max-w-full min-h-[2.75rem] rounded-xl bg-red-600 px-3 text-sm font-semibold; touch-action: manipulation; }
</style>

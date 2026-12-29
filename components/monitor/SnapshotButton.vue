<script setup lang="ts">
import { computed } from 'vue'
import type { useMonitorViewer } from '../../composables/useMonitorViewer'
import { canSavePictures } from '../../utils/savePicture'

// Beside a room's sound button: saves its picture to this phone.
const props = defineProps<{ viewer: ReturnType<typeof useMonitorViewer>; name: string }>()
defineEmits<{ save: [] }>()
const offered = canSavePictures()
/** Never an old picture as if it were of now. */
const fresh = computed(() => ['moving', 'unchecked'].includes(props.viewer.picture.value))
</script>

<template>
  <button v-if="offered && viewer.videoAvailable.value" class="snapshot" :disabled="!fresh" :aria-label="`Save a picture of ${name}`" @click="$emit('save')">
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

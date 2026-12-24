<script setup lang="ts">
import type { useMonitorViewer } from '../../composables/useMonitorViewer'
import { useRoomWatch } from '../../composables/useRoomWatch'
import { formatClockTime } from '../../utils/time'

// The warning a room gets among two, for a room on its own: nothing has been
// heard on either path for half a minute.
const props = defineProps<{ viewer: ReturnType<typeof useMonitorViewer> }>()
const watch = useRoomWatch(props.viewer)
</script>

<template>
  <p v-if="watch.lostSince.value" class="sound-lost" role="alert">
    {{ watch.everReceived.value ? 'No sound' : 'Nothing heard' }} from the nursery since {{ formatClockTime(watch.lostSince.value as Date) }}
  </p>
</template>

<style scoped>
.sound-lost { @apply absolute z-10 left-1/2 -translate-x-1/2 rounded-full bg-red-600/85 px-4 py-1.5 text-sm whitespace-nowrap; top: calc(max(1rem, env(safe-area-inset-top)) + 7.25rem); }
</style>

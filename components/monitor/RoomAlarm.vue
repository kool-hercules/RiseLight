<script setup lang="ts">
import { computed } from 'vue'
import type { useMonitorViewer } from '../../composables/useMonitorViewer'
import { useRoomAlarm } from '../../composables/useRoomAlarm'
import { useRoomWatch } from '../../composables/useRoomWatch'
import { formatClockTime } from '../../utils/time'

// For a room on its own: the warning that nothing is heard on either path, the
// alarm with it, and what the alarm can't do. Two rooms have theirs in RoomTile.
const props = defineProps<{ viewer: ReturnType<typeof useMonitorViewer> }>()
const watch = useRoomWatch(props.viewer)
const ended = computed(() => props.viewer.nurseryUnavailable.value || props.viewer.error.value === props.viewer.accessRemovedMessage)
const alarm = useRoomAlarm({ on: computed(() => true), lostSince: watch.lostSince, ended, place: 0 })
const name = computed(() => props.viewer.nurseryName.value ?? 'the nursery')
const lost = computed(() => watch.lostSince.value && (!ended.value || alarm.ringing.value) ? formatClockTime(watch.lostSince.value as Date) : null)
</script>

<template>
  <div v-if="lost" class="room-alarm" role="alert">
    <p>{{ watch.everReceived.value ? 'No sound' : 'Nothing heard' }} from {{ name }} since {{ lost }}</p>
    <button v-if="alarm.ringing.value" class="room-alarm__stop" @click="alarm.stop">Stop alarm</button>
  </div>
  <button v-if="alarm.blocked.value && !ended" class="room-alarm__unlock" @click="alarm.unlock">
    The alarm can't sound yet. Tap to turn it on
  </button>
  <p v-else-if="!ended" class="room-alarm__note">If the sound is lost, an alarm rings, but only while this page is open on your screen.</p>
</template>

<style scoped>
.room-alarm, .room-alarm__unlock, .room-alarm__note { @apply order-first basis-full max-w-sm mx-auto text-center; }
.room-alarm { @apply flex flex-col items-center gap-2 rounded-xl bg-red-600 px-4 py-3 text-sm font-semibold; overflow-wrap: anywhere; }
.room-alarm__stop { @apply h-12 w-full rounded-full bg-white px-4 text-base font-semibold text-red-700; touch-action: manipulation; }
.room-alarm__unlock { @apply min-h-[2.75rem] rounded-full bg-amber-500 px-4 text-sm font-semibold text-gray-900; }
.room-alarm__note { @apply rounded-xl bg-black/45 px-3 py-1.5 text-xs text-white/80; }
</style>

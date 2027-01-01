<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch as whenever } from 'vue'
import type { useMonitorViewer } from '../../composables/useMonitorViewer'
import { useRoomAlarm } from '../../composables/useRoomAlarm'
import { useRoomWatch, type Heard } from '../../composables/useRoomWatch'
import { recordSoundLoss } from '../../composables/useSoundLosses'
import { WARN_AFTER_MS } from '../../utils/soundEvidence'
import { formatClockTime } from '../../utils/time'

// For a room on its own: the warning from the first moment nothing is heard, and
// the alarm once that has lasted. It stays while the room is watched, through every
// retry. Two rooms have theirs in RoomTile.
const props = defineProps<{
  viewer: ReturnType<typeof useMonitorViewer>
  /** Sound may play, so it may ring. Until then only a loss of 30 seconds is told. */
  on: boolean
}>()
const watch = useRoomWatch(props.viewer)
// Whether the page may say Live: only once real sound was heard, and while it is.
// `blocked`: the alarm couldn't ring now, which the page says over the picture.
// `received`: its sound has arrived, played or not.
const emit = defineEmits<{ sound: [heard: Heard]; received: []; blocked: [value: boolean] }>()
whenever(watch.heard, heard => emit('sound', heard), { immediate: true })
whenever(watch.everReceived, () => emit('received'))
const ended = computed(() => props.viewer.nurseryUnavailable.value || props.viewer.error.value === props.viewer.accessRemovedMessage)
const alarm = useRoomAlarm({ on: computed(() => props.on), lostSince: watch.lostSince, goneSince: watch.goneSince, everReal: watch.everReal, ended, silentHere: watch.silentHere, place: 0 })
whenever(() => alarm.blocked.value && !ended.value, value => emit('blocked', value), { immediate: true })
defineExpose({ unlock: alarm.unlock, waitsForTap: alarm.waitsForTap })
const name = computed(() => props.viewer.nurseryName.value ?? 'the nursery')
// While it is connected, the page says what a room never heard is waiting for, and a short reconnect changes nothing about that.
/** Seconds in a row without a connection. Counted, so that the time a phone slept isn't one. */
const cutFor = ref(0)
const counting = setInterval(() => { if (props.viewer.state.value !== 'connected') cutFor.value++ }, 1_000)
onBeforeUnmount(() => clearInterval(counting))
whenever(() => props.viewer.state.value, state => { if (state === 'connected') cutFor.value = 0 }, { flush: 'sync' })
const told = computed(() => props.on || watch.everReceived.value || cutFor.value * 1_000 >= WARN_AFTER_MS)
const lost = computed(() => watch.lostSince.value && told.value && !alarm.settling.value && (!ended.value || alarm.ringing.value) ? formatClockTime(watch.lostSince.value as Date) : null)
// Before that: a normal change of path takes a second or two, and has to show too.
const quiet = computed(() => !props.on || lost.value || ended.value ? null : watch.quietFor.value)
/** Lost for good if the phone has left the house: the one thing to check. */
const sameWiFi = computed(() => props.viewer.homeOnly.value && !['connected', 'offline'].includes(props.viewer.state.value))
const doing = computed(() => ({ switching: 'Switching to the other connection', offline: 'This phone is offline', connected: 'Connected, but nothing is heard' } as Record<string, string>)[props.viewer.state.value] ?? 'Reconnecting')

// The last day's gaps with their times: a night can be read in the morning.
let room = ''
// The first connection may have to say which room this is.
whenever(() => props.viewer.nurseryId.value, id => { if (id && !room) room = id }, { immediate: true, flush: 'sync' })
whenever(watch.gap, gap => { if (gap) recordSoundLoss({ room, ...gap }) }, { flush: 'sync' })
</script>

<template>
  <template v-if="on || lost">
    <div v-if="lost" class="room-alarm" role="alert">
      <p>{{ watch.everReceived.value ? 'No sound' : 'Nothing heard' }} from {{ name }} since {{ lost }}</p>
      <p v-if="sameWiFi" class="room-alarm__hint">Reconnecting. This phone has to be on the iPad’s Wi-Fi.</p>
      <button v-if="alarm.ringing.value" class="room-alarm__stop" @click="alarm.stop">Stop alarm</button>
    </div>
    <div v-else-if="quiet !== null" class="room-alarm" role="alert">
      <p class="room-alarm__title">No sound from {{ name }}</p>
      <p>{{ doing }}<span aria-hidden="true"> · {{ quiet }} s</span></p>
    </div>
    <p v-else-if="watch.wasQuietFor.value && !ended" class="room-alarm__back" role="status">Sound is back. There was none for {{ watch.wasQuietFor.value }} seconds.</p>
    <div v-if="lost || quiet !== null" class="room-alarm__frame" aria-hidden="true" />
    <p v-if="alarm.unable.value" class="room-alarm__unable" role="alert">No alarm: this browser can’t ring one. Update it, or use the RiseLight app.</p>
  </template>
</template>

<style scoped>
.room-alarm, .room-alarm__back, .room-alarm__unable { @apply mx-auto w-full max-w-md rounded-xl px-4 py-2 text-center text-sm font-semibold; overflow-wrap: anywhere; }
.room-alarm { @apply flex flex-col items-center gap-1.5 bg-red-600 text-base; }
.room-alarm__title { @apply text-lg leading-tight; }
.room-alarm__hint { @apply text-sm font-medium leading-tight; }
/* Seen from across the room, whatever the picture shows. */
.room-alarm__frame { @apply fixed inset-0 z-30 pointer-events-none; box-shadow: inset 0 0 0 6px #dc2626; }
.room-alarm__back, .room-alarm__unable { @apply bg-amber-400 text-gray-900; }
.room-alarm__stop { @apply min-h-[2.75rem] w-full rounded-full bg-white px-4 font-semibold text-red-700; touch-action: manipulation; }
@media (orientation: landscape) and (max-height: 500px) {
  .room-alarm { @apply max-w-2xl flex-row justify-center gap-4 py-1; }
  .room-alarm__stop { @apply w-auto shrink-0; }
}
/* As in WatchNotices.vue. */
@media (max-width: 340px), (orientation: landscape) and (max-height: 380px) { .room-alarm { font-size: min(1rem, 16px); line-height: 1.25; } .room-alarm__title { font-size: min(1.125rem, 18px); } .room-alarm__stop { min-height: 44px; font-size: min(1rem, 16px); } }
</style>

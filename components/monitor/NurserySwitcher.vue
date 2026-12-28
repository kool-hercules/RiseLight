<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { DeviceCredential, MonitorConnectionState, Nursery } from '../../types/monitor'
import { REFRESH_MS, useNurseries, useNurseriesRefresh } from '../../composables/useNurseries'
import { isReady, presenceLabel } from '../../utils/nurseryStatus'
import type { Heard } from '../../composables/useRoomWatch'
import type { PictureState } from '../../utils/pictureEvidence'

// One button per nursery, always on screen while a family has more than one,
// so the parent can see which room is playing and change it with one tap.
// Families with one nursery see nothing.

const props = defineProps<{
  credential: DeviceCredential | null
  /** The room playing, or being connected to. */
  currentId: string | null
  state: MonitorConnectionState
  videoAvailable: boolean
  /** Whether what is on screen moves. */
  picture?: PictureState | 'none'
  /** The server refused the current room: show the others even if only one is left. */
  unavailable: boolean
  /** What is heard of the room from this phone. */
  sound?: Heard | 'muted' | 'blocked'
}>()
const emit = defineEmits<{ switch: [nursery: Pick<Nursery, 'id' | 'displayName'>] }>()

const nurseries = useNurseries()
const rooms = computed(() => nurseries.list.value?.nurseries ?? [])
const visible = computed(() => rooms.value.length > 1 || (props.unavailable && rooms.value.length > 0))

const isCurrent = (room: Pick<Nursery, 'id'>): boolean => room.id === props.currentId && !props.unavailable
const live = computed(() => props.state === 'connected' && props.videoAvailable && (props.sound ?? 'live') === 'live' &&
  !['frozen', 'missing', 'unchecked'].includes(props.picture ?? ''))
/** The current room was heard since it was opened. */
const heardBefore = ref(false)
watch([() => props.currentId, () => props.sound], ([id, sound], [before]) => {
  heardBefore.value = id === before && (heardBefore.value || (sound !== undefined && sound !== 'none'))
})
/** Its iPad was out of LiveKit on purpose and is being called: nothing is missing yet. */
const called = computed(() => !props.videoAvailable && !heardBefore.value && !nurseries.stale.value &&
  rooms.value.some(room => isCurrent(room) && (room.asleep || room.returning)))
const currentStatus = computed(() => {
  if (live.value) return 'Live'
  if (props.state === 'connected' && props.picture === 'frozen') return 'Picture frozen'
  if (props.state === 'connected' && props.picture === 'unchecked') return 'Picture not checked'
  if (props.state === 'connected' && props.sound === 'muted') return 'Muted'
  if (props.state === 'connected' && props.sound === 'blocked') return 'No sound yet'
  if (props.state === 'connected' && props.sound === 'silent') return 'Microphone is silent'
  if (props.state === 'connected' && props.sound === 'none') return called.value ? 'No picture yet' : 'No sound'
  if (props.state === 'connected' && (props.sound ?? 'live') !== 'live') return 'Sound not checked'
  if (props.state === 'connected') return 'No picture yet'
  if (props.state === 'offline') return 'Offline'
  if (props.state === 'switching') return 'Switching'
  return props.state === 'reconnecting' ? 'Reconnecting' : 'Connecting'
})
const statusOf = (room: Nursery): string | null =>
  isCurrent(room) ? currentStatus.value : presenceLabel(room, nurseries.stale.value)

// Keep the current room's button on screen when the row scrolls.
const row = ref<HTMLElement | null>(null)
watch([() => props.currentId, visible], () => {
  row.value?.querySelector('[aria-pressed="true"]')?.scrollIntoView?.({ inline: 'center', block: 'nearest' })
}, { flush: 'post' })

// Only with a choice of rooms to keep current (or no list yet). A phone left
// open on a family's only nursery all night must not keep the database awake:
// it finds a second one on coming back to the page or the room reconnecting.
// Also while on a room the list no longer has: it was removed, and the viewer
// has to notice even if one check fails.
const missing = computed(() => Boolean(props.currentId) && !props.unavailable && !rooms.value.some(isCurrent))
// And while waiting for a picture, to say whether that nursery is even on.
const waiting = computed(() => props.state === 'connected' && !props.videoAvailable)
const polls = computed(() => !nurseries.list.value || visible.value || missing.value || waiting.value)
const refresh = useNurseriesRefresh(() => props.credential as DeviceCredential | null, () => polls.value ? REFRESH_MS : null)
// "Off" must not be left over from before: check again whenever a room
// comes up or changes, as well as on the timer.
watch([() => props.currentId, live], refresh)
</script>

<template>
  <div v-if="visible" ref="row" class="nursery-switcher" role="group" aria-label="Nursery">
    <button
      v-for="room in rooms"
      :key="room.id"
      class="nursery-switcher__room"
      :class="{ 'nursery-switcher__room--off': !isCurrent(room) && !isReady(room, nurseries.stale.value) }"
      :aria-pressed="isCurrent(room)"
      @click="emit('switch', { id: room.id, displayName: room.displayName })"
    >
      <span class="nursery-switcher__name">{{ room.displayName }}</span>
      <span v-if="statusOf(room)" class="nursery-switcher__status">
        <span v-if="isCurrent(room)" class="nursery-switcher__dot" :class="{ 'nursery-switcher__dot--live': live }" aria-hidden="true" />
        {{ statusOf(room) }}
      </span>
    </button>
  </div>
</template>

<style scoped>
.nursery-switcher {
  @apply absolute z-10 left-0 right-0 flex gap-2 px-4 overflow-x-auto;
  top: calc(max(1rem, env(safe-area-inset-top)) + 3.5rem);
  /* Centred when the rooms fit, scrollable from the first one when they don't. */
  justify-content: safe center;
  scrollbar-width: none;
}
.nursery-switcher__room {
  @apply shrink-0 rounded-2xl bg-black/65 px-4 text-white/85 flex flex-col items-center justify-center;
  min-height: 3rem;
  min-width: 6rem;
  max-width: 11rem;
  touch-action: manipulation;
}
.nursery-switcher__room--off { @apply text-white/50 border border-dashed border-white/25; }
.nursery-switcher__room[aria-pressed='true'] { @apply bg-white text-gray-900; }
.nursery-switcher__room:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
.nursery-switcher__name { @apply block max-w-full truncate text-sm font-semibold; }
.nursery-switcher__status { @apply flex items-center gap-1.5 text-xs opacity-80 whitespace-nowrap; }
.nursery-switcher__dot { @apply w-2 h-2 rounded-full bg-amber-500; }
.nursery-switcher__dot--live { @apply bg-green-600; }
</style>

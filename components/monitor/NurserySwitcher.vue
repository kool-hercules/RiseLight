<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { DeviceCredential, MonitorConnectionState, Nursery } from '../../types/monitor'
import { HOME_REFRESH_MS, REFRESH_MS, useNurseries, useNurseriesRefresh } from '../../composables/useNurseries'
import { mutedRooms } from '../../utils/mutedRooms'
import { isReady, isUnsure, presenceLabel } from '../../utils/nurseryStatus'

// One tab per nursery, always on screen while a family has more than one, and
// one for two of them together. How the rooms on screen are doing stands above
// their pictures; a tab only says so of a room that isn't, when something is wrong.
// Families with one nursery see nothing.

const props = defineProps<{
  credential: DeviceCredential | null
  /** The room on screen, or being connected to; null with two of them. */
  currentId: string | null
  state: MonitorConnectionState
  videoAvailable: boolean
  /** It is seen and heard. */
  live: boolean
  /** The server refused the current room: show the others even if only one is left. */
  unavailable: boolean
  /** Two rooms can be shown together, and whether they are. */
  two?: 'offered' | 'shown'
}>()
const emit = defineEmits<{ switch: [nursery: Pick<Nursery, 'id' | 'displayName'>]; two: [] }>()

const nurseries = useNurseries()
const rooms = computed(() => nurseries.list.value?.nurseries ?? [])
const visible = computed(() => rooms.value.length > 1 || (props.unavailable && rooms.value.length > 0))

const isCurrent = (room: Pick<Nursery, 'id'>): boolean => room.id === props.currentId && !props.unavailable
const wrong = (room: Nursery): string | null => {
  const stale = nurseries.stale.value
  if (isCurrent(room) || props.two === 'shown' || stale === 'checking' || isReady(room, stale) || (!stale && room.online && !room.capture)) return null
  if (isUnsure(room, stale)) return 'May ask first'
  return !stale && room.online === false ? 'Off' : presenceLabel(room, stale)
}

// Keep the current room's button on screen when the row scrolls.
const row = ref<HTMLElement | null>(null)
watch([() => props.currentId, visible], () => {
  row.value?.querySelector('[aria-pressed="true"]')?.scrollIntoView?.({ inline: 'center', block: 'nearest' })
}, { flush: 'post' })

// Only with a choice of rooms to keep current (or no list yet). A phone left
// open on a family's only nursery all night has nothing to ask:
// it finds a second one on coming back to the page or the room reconnecting.
// Also while on a room the list no longer has: it was removed, and the viewer
// has to notice even if one check fails.
const missing = computed(() => Boolean(props.currentId) && !props.unavailable && !rooms.value.some(isCurrent))
// And while waiting for a picture, to say whether that nursery is even on.
const waiting = computed(() => props.state === 'connected' && !props.videoAvailable)
/** Its iPad may be off, which the service notices late if it lost its power. */
const lost = computed(() => nurseries.list.value?.homeOnly === true && props.state === 'reconnecting')
const polls = computed(() => !nurseries.list.value || visible.value || missing.value || waiting.value || lost.value)
const every = (): number | null => {
  if (!polls.value) return null
  if (!nurseries.list.value?.homeOnly || missing.value || waiting.value || lost.value) return REFRESH_MS
  // With two on screen, TwoRooms.vue knows how they are and asks.
  return props.two === 'shown' ? null : props.live ? HOME_REFRESH_MS : REFRESH_MS
}
const refresh = useNurseriesRefresh(() => props.credential as DeviceCredential | null, every)
// "Off" must not be left over from before: check again whenever a room
// comes up or changes, as well as on the timer.
watch([() => props.currentId, () => props.live], refresh)
</script>

<template>
  <div v-if="visible" ref="row" class="nursery-switcher" :class="{ 'nursery-switcher--many': rooms.length > 2 }" role="group" aria-label="Nursery">
    <button
      v-for="room in rooms"
      :key="room.id"
      class="nursery-switcher__room"
      :aria-pressed="isCurrent(room)"
      @click="emit('switch', { id: room.id, displayName: room.displayName })"
    >
      <span class="nursery-switcher__name">{{ room.displayName }}</span>
      <svg v-if="mutedRooms.has(room.id)" class="nursery-switcher__muted" viewBox="0 0 20 20" role="img" aria-label="Muted" data-testid="tab-muted"><path d="M3 7.5v5h3l4 3.5V4L6 7.5z" fill="currentColor" /><path d="m13 7.5 5 5m0-5-5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
      <span v-if="wrong(room)" class="nursery-switcher__status" :class="{ 'nursery-switcher__status--calm': isUnsure(room, nurseries.stale.value) }">{{ wrong(room) }}</span>
    </button>
    <button v-if="two" class="nursery-switcher__room nursery-switcher__two" :aria-pressed="two === 'shown'" :aria-label="rooms.length > 2 ? 'See two rooms' : 'See both rooms'" @click="two === 'shown' || emit('two')">
      <span class="nursery-switcher__name">{{ rooms.length > 2 ? 'Two' : 'Both' }}</span>
    </button>
  </div>
</template>

<style scoped>
.nursery-switcher { @apply flex min-w-0 flex-1 gap-1 overflow-x-auto rounded-2xl bg-white/10 p-1; scrollbar-width: none; }
.nursery-switcher__room {
  @apply relative flex flex-col items-center justify-center rounded-xl px-2 text-white/85;
  /* Long names give way before the row has to scroll. */
  flex: 1 1 auto;
  min-height: 2.75rem;
  min-width: 4rem;
  touch-action: manipulation;
}
.nursery-switcher__two { flex-shrink: 0; min-width: 3.5rem; }
.nursery-switcher__room[aria-pressed='true'] { @apply bg-white text-gray-900; }
.nursery-switcher__room:focus-visible { outline: 2px solid #60a5fa; outline-offset: -2px; }
.nursery-switcher__name { @apply block max-w-full truncate text-sm font-semibold; }
/* In the corner, where it takes no width. */
.nursery-switcher__muted { @apply absolute right-1 top-1; width: 12px; height: 12px; }
.nursery-switcher__status { @apply block max-w-full truncate text-xs text-amber-300; }
.nursery-switcher__status--calm { @apply text-white/65; }
@media (orientation: landscape) and (max-height: 500px) {
  .nursery-switcher { @apply rounded-xl p-0; }
  .nursery-switcher__room { @apply px-1.5; min-width: 3rem; }
  .nursery-switcher__two { min-width: 2.75rem; }
  .nursery-switcher__name { @apply text-xs; }
  /* With larger letters two words fit beside each other, not three. */
  .nursery-switcher__status--calm { white-space: normal; line-height: 1.25; }
  /* The line at the picture says which room that is: only the other ways to go. */
  .nursery-switcher__room[aria-pressed='true'] { display: none; }
}
</style>

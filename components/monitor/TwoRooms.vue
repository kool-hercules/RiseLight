<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useLostSoundRing } from '../../composables/useLostSoundRing'
import { useNurseriesRefresh } from '../../composables/useNurseries'
import type { DeviceCredential } from '../../types/monitor'
import { useNurseries, type NurseryChoice } from '../../composables/useNurseries'
import { hearingSummary, isChosen, type RoomReport, type SoundChoice } from '../../utils/roomStatus'
import type { ListenBoost } from '../../utils/listenBoost'
import { LOCAL_NETWORK_OFF, NOTIFICATIONS_OFF } from '../../utils/nativeMonitorAudio'
import LostSoundRing from './LostSoundRing.vue'
import RoomTile from './RoomTile.vue'
import TapToListen from './TapToListen.vue'

// Two rooms at once: stacked in portrait, side by side in landscape. Each tile
// watches its own room; this only arranges them and says which are heard.

const props = defineProps<{
  credential: DeviceCredential | null
  rooms: readonly [NurseryChoice, NurseryChoice]
  boost: ListenBoost
  /** iPhone app: sound and alarms are native, so they don't need this page. */
  nativeAudio?: boolean
  /** iPhone app: they go on with the phone locked. */
  backgroundSound?: boolean
  pictureFilter?: string
  /** The browser won't keep the screen on. */
  screenMaySleep?: boolean
}>()
const emit = defineEmits<{
  replace: [id: string, nursery: NurseryChoice]
  /** Back to watching one room. */
  single: [nursery: NurseryChoice]
  refused: []
}>()

const nurseries = useNurseries()
const list = computed(() => nurseries.list.value?.nurseries ?? [])
const others = computed(() => list.value.filter(room => !props.rooms.some(shown => shown.id === room.id)))
const listed = (room: NurseryChoice) => list.value.find(item => item.id === room.id)
const nameOf = (room: NurseryChoice): string => listed(room)?.displayName ?? room.displayName

const large = ref<string | null>(null)
const sizeOf = (room: NurseryChoice) => !large.value ? 'half' : large.value === room.id ? 'large' : 'small'

// Not kept across reloads: a room silenced yesterday must not look quiet today.
const sound = ref<SoundChoice>('both')
const heard = reactive<Record<string, RoomReport>>({})
const report = computed(() => props.rooms.map(room => ({
  name: nameOf(room),
  chosen: isChosen(sound.value, room.id),
  playing: heard[room.id]?.playing ?? false,
  checked: heard[room.id]?.checked ?? false,
  blocked: heard[room.id]?.blocked ?? false
})))
const blocked = computed(() => report.value.some(room => room.chosen && room.blocked) || Object.values(heard).some(room => room.stopped))
const notificationsOff = computed(() => Object.values(heard).some(room => room.notificationsOff))
const localNetworkOff = computed(() => Object.values(heard).some(room => room.localNetworkOff))
/** One answer for the device, so any room that knows it will do. */
const notifications = computed(() => {
  const known = Object.values(heard).flatMap(room => room.notifications ?? [])
  return known.find(answer => answer !== 'waiting') ?? known[0]
})
const { alertsNobody } = useLostSoundRing()
const alarms = computed(() => props.rooms.map(room => heard[room.id]?.alarm ?? 'off'))
/** iPhone app: false for a build that always rings, about which the page says what it always did. */
const ringSetting = computed(() => Object.values(heard).some(room => room.ringSetting))
const alarmBlocked = computed(() => alarms.value.includes('blocked'))
const summary = computed(() => hearingSummary(report.value))

const tiles = ref<InstanceType<typeof RoomTile>[]>([])
// Straight from the tap, while the browser still counts it as one.
const enableAudio = (): void => { for (const tile of tiles.value) void tile.enableAudio() }
// Native sound was stopped for every room, and is wanted after all.
defineExpose({ listenAgain: enableAudio })
const choose = (choice: SoundChoice): void => {
  sound.value = choice
  enableAudio()
}

watch(() => props.rooms.map(room => room.id), ids => {
  if (large.value && !ids.includes(large.value)) large.value = null
  // The only room being heard was swapped for another: hear both, never neither.
  if (sound.value !== 'both' && !ids.includes(sound.value)) sound.value = 'both'
  for (const id of Object.keys(heard)) if (!ids.includes(id)) delete heard[id]
})

const single = (): void => {
  const wanted = large.value ?? (sound.value === 'both' ? null : sound.value)
  // Never a room that is gone while the other is still there to watch.
  const there = props.rooms.filter(item => !heard[item.id]?.gone)
  const room = there.find(item => item.id === wanted) ?? there[0] ?? props.rooms[0]
  emit('single', { id: room.id, displayName: nameOf(room) })
}
const dismiss = (gone: NurseryChoice): void => {
  const room = props.rooms.find(item => item.id !== gone.id)!
  emit('single', { id: room.id, displayName: nameOf(room) })
}

// Which iPads are off, new names and rooms that were removed.
useNurseriesRefresh(() => props.credential)
</script>

<template>
  <div class="two-rooms">
    <div class="two-rooms__rooms">
    <div class="two-rooms__tiles">
      <RoomTile
        v-for="(room, place) in rooms"
        :key="room.id"
        ref="tiles"
        :nursery="room"
        :off="!nurseries.stale.value && listed(room)?.online === false"
        :last-seen-at="listed(room)?.lastSeenAt"
        :chosen="isChosen(sound, room.id)"
        :boost="boost"
        :background-sound="backgroundSound"
        :picture-filter="pictureFilter"
        :size="sizeOf(room)"
        :others="others"
        :place="place"
        @resize="large = large === room.id ? null : room.id"
        @replace="next => emit('replace', room.id, next)"
        @dismiss="dismiss(room)"
        @refused="emit('refused')"
        @report="value => { heard[room.id] = value }"
      />
    </div>
      <!-- Not in the iPhone app: there one room can stop while the other plays, and this would stand for both. -->
      <TapToListen v-if="!nativeAudio && (blocked || alarmBlocked)" :sound="blocked" :alarm="alarmBlocked" @tap="enableAudio" />
    </div>
    <div class="two-rooms__controls">
      <!-- First, so it is seen before the night without scrolling. -->
      <LostSoundRing v-if="!nativeAudio || ringSetting" :in-app="nativeAudio" :notifications="notifications" />
      <p v-if="alarms.includes('unable')" class="two-rooms__unable" role="alert">No alarm: this browser can’t ring one.</p>
      <button v-if="nativeAudio && blocked" class="two-rooms__unblock" @click="enableAudio">Tap to turn sound on</button>
      <p v-else class="two-rooms__summary" role="status">{{ summary }}</p>
      <div class="two-rooms__sound" role="group" aria-label="Which room to hear">
        <button v-for="room in rooms" :key="room.id" :aria-pressed="sound === room.id" @click="choose(room.id)">{{ nameOf(room) }}</button>
        <button :aria-pressed="sound === 'both'" @click="choose('both')">Both</button>
      </div>
      <div class="two-rooms__actions">
        <button @click="single">One room</button>
        <slot />
      </div>
      <p v-if="notificationsOff && !(ringSetting && alertsNobody(notifications))" class="two-rooms__note" role="status"><strong>{{ NOTIFICATIONS_OFF }}</strong></p>
      <p v-if="localNetworkOff" class="two-rooms__note" role="status">{{ LOCAL_NETWORK_OFF }}</p>
      <p v-if="nativeAudio" class="two-rooms__note">
        {{ backgroundSound
          ? ringSetting
            ? 'Both rooms keep playing, each checked by itself, when you leave the app or lock your phone.'
            : 'Both rooms keep playing, each with its own alarm, when you leave the app or lock your phone.'
          : 'Background sound is off: both rooms are watched only while RiseLight is open.' }}
      </p>
      <p v-else class="two-rooms__note">
        Both rooms are watched only while this page is open on your screen.
        <template v-if="alarms.some(alarm => alarm === 'ready' || alarm === 'blocked')">The alarm can ring only then, and does for a room you aren't hearing too.</template>
        <strong v-if="screenMaySleep">This phone may turn its screen off by itself.</strong>
      </p>
    </div>
  </div>
</template>

<style scoped>
.two-rooms {
  /* What doesn't fit under the header scrolls. */
  @apply absolute inset-x-0 bottom-0 flex flex-col gap-2 px-2 overflow-y-auto;
  top: calc(max(1rem, env(safe-area-inset-top)) + 3.25rem);
  padding-bottom: max(.5rem, env(safe-area-inset-bottom));
}
.two-rooms__rooms { @apply relative flex flex-col gap-2; flex: 1 0 auto; }
.two-rooms__tiles { @apply flex flex-col gap-2; flex: 1 0 auto; }
/* Under the rooms, not over them: a room's warning stays readable. A tap on the rooms counts too. */
.two-rooms__rooms > .tap-to-listen { @apply static shrink-0 bg-transparent px-0; }
.two-rooms__rooms > .tap-to-listen::before { content: ''; @apply absolute inset-0; }
.two-rooms__rooms > .tap-to-listen > :deep(span) { @apply relative py-3; }
.two-rooms__controls { @apply shrink-0 flex flex-col items-center gap-2; }
.two-rooms__summary { @apply max-w-full text-center text-sm font-semibold; overflow-wrap: anywhere; }
.two-rooms__unable { @apply rounded-xl bg-amber-400 px-4 py-2 text-center text-base font-bold text-gray-900; }
.two-rooms__unblock { @apply h-11 w-full max-w-md rounded-full bg-amber-500 px-4 text-sm font-semibold text-gray-900; }
.two-rooms__sound { @apply grid grid-cols-3 gap-1 w-full max-w-md rounded-full bg-white/10 p-1; }
.two-rooms__sound button { @apply h-11 min-w-0 truncate rounded-full px-3 text-sm; touch-action: manipulation; }
.two-rooms__sound button[aria-pressed='true'] { @apply bg-blue-600 font-semibold; }
.two-rooms__actions { @apply flex flex-wrap justify-center gap-2; }
.two-rooms__actions :deep(button), .two-rooms__actions button { @apply h-11 rounded-full bg-white/10 px-3 text-xs; }
.two-rooms__note { @apply text-center text-xs text-white/65; }
.two-rooms__note strong { @apply font-semibold text-amber-300; }
.two-rooms button:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
@media (orientation: landscape) {
  .two-rooms { padding-left: max(.5rem, env(safe-area-inset-left)); padding-right: max(.5rem, env(safe-area-inset-right)); }
  .two-rooms__tiles { @apply flex-row; }
}
/* A phone on its side: everything under the pictures in two short rows. */
@media (orientation: landscape) and (max-height: 500px) {
  .two-rooms { @apply gap-1; top: calc(max(1rem, env(safe-area-inset-top)) + 2.75rem); }
  .two-rooms__controls { @apply grid items-center gap-x-3 gap-y-0.5; grid-template-columns: minmax(0, 1fr) auto; }
  .two-rooms__sound { @apply max-w-none; }
  .two-rooms__actions { @apply flex-nowrap; }
  .two-rooms__sound, .two-rooms__actions { order: 1; }
  .two-rooms__summary, .two-rooms__unblock { order: 2; }
  .two-rooms__summary { @apply text-left; }
  .two-rooms__unblock { @apply h-9 max-w-none; }
  .two-rooms__controls > .lost-ring { order: 3; grid-column: 1 / -1; }
  /* As wide as the buttons above it, never wider: that would squeeze the sound choice. */
  .two-rooms__note { order: 3; width: 0; min-width: 100%; }
}
</style>

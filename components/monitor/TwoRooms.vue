<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useNurseriesRefresh } from '../../composables/useNurseries'
import type { DeviceCredential } from '../../types/monitor'
import { useNurseries, type NurseryChoice } from '../../composables/useNurseries'
import { worstLocked } from '../../utils/lockedPhone'
import { hearingSummary, type RoomReport } from '../../utils/roomStatus'
import type { ListenBoost } from '../../utils/listenBoost'
import { useWatchPlaces } from '../../composables/useWatchPlaces'
import { useLostSoundRing } from '../../composables/useLostSoundRing'
import { isDeaf } from '../../utils/soundHold'
import RoomTile from './RoomTile.vue'
import TapToListen from './TapToListen.vue'
import WatchNotices from './WatchNotices.vue'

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
const { alerts } = useWatchPlaces()
const list = computed(() => nurseries.list.value?.nurseries ?? [])
const others = computed(() => list.value.filter(room => !props.rooms.some(shown => shown.id === room.id)))
const listed = (room: NurseryChoice) => list.value.find(item => item.id === room.id)
const nameOf = (room: NurseryChoice): string => listed(room)?.displayName ?? room.displayName

const large = ref<string | null>(null)
const sizeOf = (room: NurseryChoice) => !large.value ? 'half' : large.value === room.id ? 'large' : 'small'

// Not kept across reloads: a room silenced yesterday must not look quiet today.
const muted = reactive(new Set<string>())
const heard = reactive<Record<string, RoomReport>>({})
const report = computed(() => props.rooms.map(room => ({
  name: nameOf(room),
  chosen: !muted.has(room.id),
  playing: heard[room.id]?.playing ?? false,
  checked: heard[room.id]?.checked ?? false,
  blocked: heard[room.id]?.blocked ?? false,
  hold: heard[room.id]?.hold
})))
/** Both wait for the same tap. */
const bothBlocked = computed(() => report.value.every(room => room.chosen && room.blocked))
const blocked = computed(() => report.value.some(room => room.chosen && room.blocked) || Object.values(heard).some(room => room.stopped))
const notificationsOff = computed(() => Object.values(heard).some(room => room.notificationsOff))
const localNetworkOff = computed(() => Object.values(heard).some(room => room.localNetworkOff))
/** One answer for the device, so any room that knows it will do. */
const notifications = computed(() => {
  const known = Object.values(heard).flatMap(room => room.notifications ?? [])
  return known.find(answer => answer !== 'waiting') ?? known[0]
})
/** iPhone app: rooms nothing is listening to, whatever the other one does. */
const notListening = computed(() => props.nativeAudio ? props.rooms.filter(room => heard[room.id]?.stopped || heard[room.id]?.gone).map(nameOf) : [])
const alarms = computed(() => props.rooms.map(room => heard[room.id]?.alarm ?? 'off'))
/** iPhone app: false for a build that always rings, about which the page says what it always did. */
const ringSetting = computed(() => Object.values(heard).some(room => room.ringSetting))
const alarmBlocked = computed(() => alarms.value.includes('blocked'))
const { quiet: noRing } = useLostSoundRing()
/** As for one room: the ring is turned on here, and could not sound before a tap. */
const tapToRing = computed(() => alarmBlocked.value || (!props.nativeAudio && noRing.value === null && report.value.some(room => room.chosen && room.blocked && !isDeaf(room.hold))))
const mayNotRing = computed(() => !props.nativeAudio && noRing.value === null && report.value.some(room => room.chosen && room.blocked && isDeaf(room.hold)))
/** One speaker for every room: what took one room's sound took them all. */
const held = computed(() => report.value.filter(room => room.chosen && room.blocked && room.hold))
const hold = computed(() => held.value.find(room => !room.hold?.oneRoom || room.hold.broken)?.hold ?? held.value[0]?.hold ?? null)
/** Unless only one room can't be played here. */
const heldRoom = computed(() => held.value.length === 1 && hold.value?.oneRoom && report.value.filter(room => room.chosen).length > 1 ? held.value[0]!.name : null)
const summary = computed(() => hearingSummary(report.value))

const tiles = ref<InstanceType<typeof RoomTile>[]>([])
// Straight from the tap, while the browser still counts it as one.
const enableAudio = (): void => { for (const tile of tiles.value) void tile.enableAudio() }
/** A tap anywhere on the page. In the iPhone app one room can stop while the other plays, so there each has its own button. */
const tapped = (): void => { if (!props.nativeAudio && (blocked.value || alarmBlocked.value)) enableAudio() }
const loud = computed(() => props.rooms.filter(room => heard[room.id]?.loud).map(nameOf))
/** For the dim screen. A loud room is said brightly there: the open app sends no notification. */
const night = computed(() => ({
  status: loud.value.length ? `Loud now: ${loud.value.join(' and ')}. ${summary.value}` : summary.value,
  well: !loud.value.length && report.value.some(room => room.chosen) && report.value.every(room => !room.chosen || (room.playing && room.checked && !room.blocked)),
  gone: Object.values(heard).some(room => room.gone),
  locked: worstLocked(props.rooms.map(room => heard[room.id]?.locked ?? 'unsure'))
}))
defineExpose({ listenAgain: enableAudio, tapped, night })
const choose = (id: string, hear: boolean): void => { if (hear) muted.delete(id); else muted.add(id) }

watch(() => props.rooms.map(room => room.id), ids => {
  if (large.value && !ids.includes(large.value)) large.value = null
  for (const id of [...muted]) if (!ids.includes(id)) muted.delete(id)
  for (const id of Object.keys(heard)) if (!ids.includes(id)) delete heard[id]
})

const dismiss = (gone: NurseryChoice): void => {
  const room = props.rooms.find(item => item.id !== gone.id)!
  emit('single', { id: room.id, displayName: nameOf(room) })
}

// Which iPads are off, new names and rooms that were removed.
useNurseriesRefresh(() => props.credential)
</script>

<template>
  <div class="two-rooms">
    <Teleport :to="alerts ?? 'body'" :disabled="!alerts">
      <TapToListen v-if="!nativeAudio && (blocked || alarmBlocked)" :sound="blocked" :alarm="tapToRing" :may-not-ring="mayNotRing" :rings="Object.values(heard).some(room => room.ringsOnTap)" :both="bothBlocked" :hold="hold" :room="heldRoom" :sleepy="screenMaySleep" @tap="enableAudio" />
      <button v-else-if="nativeAudio && blocked" class="two-rooms__unblock" @click="enableAudio">Tap to turn sound on</button>
    </Teleport>
    <p class="two-rooms__summary" role="status">{{ summary }}</p>
    <div class="two-rooms__tiles">
      <RoomTile
        v-for="(room, place) in rooms"
        :key="room.id"
        ref="tiles"
        :nursery="room"
        :off="!nurseries.stale.value && listed(room)?.online === false"
        :last-seen-at="listed(room)?.lastSeenAt"
        :chosen="!muted.has(room.id)"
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
        @choose="hear => choose(room.id, hear)"
      />
    </div>
    <WatchNotices
      :in-app="nativeAudio"
      :ring-setting="!nativeAudio || ringSetting"
      :notifications="notifications"
      :notifications-off="notificationsOff"
      :local-network-off="localNetworkOff"
      :background-sound="backgroundSound"
      :not-listening-to="notListening.join(' or ') || undefined"
      :listens-to-none="notListening.length === rooms.length"
      :screen-may-sleep="screenMaySleep"
      :no-ring-for="nativeAudio ? undefined : report.filter((_, place) => alarms[place] === 'waiting').map(room => room.name).join(' or ') || undefined"
      :tap-first="tapToRing"
      :interrupted="Boolean(hold)"
      :may-not-ring="mayNotRing"
      :unable="alarms.includes('unable')"
      :rooms="rooms.map(room => ({ id: room.id, name: nameOf(room) }))"
    />
  </div>
</template>

<style scoped>
/* Its parts stand in the page itself, so that the lines at the foot may cover everything above them there. */
.two-rooms { display: contents; }
.two-rooms__tiles { @apply flex w-full flex-col gap-1; flex: 1 0 auto; }
/* The rooms show it themselves; this is for a screen reader. */
.two-rooms__summary { @apply sr-only; }
.two-rooms__unblock { @apply min-h-[2.75rem] w-full max-w-md shrink-0 rounded-2xl bg-amber-400 px-4 text-lg font-bold text-gray-900; }
@media (orientation: landscape) { .two-rooms__tiles { @apply flex-row; } }
@media (orientation: landscape) and (max-height: 500px) { .two-rooms__unblock { @apply max-w-none rounded-xl text-base; } }
</style>

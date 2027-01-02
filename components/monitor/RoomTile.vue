<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { NurseryChoice } from '../../composables/useNurseries'
import { useMonitorViewer } from '../../composables/useMonitorViewer'
import { useNativeRoomWatch } from '../../composables/useNativeRoomWatch'
import { useRoomAlarm } from '../../composables/useRoomAlarm'
import { useFamilyRooms } from '../../composables/useFamilyRooms'
import { useNoPictureReason } from '../../composables/useNoPictureReason'
import { useRoomWatch } from '../../composables/useRoomWatch'
import { reconnectIPad } from '../../utils/joinInvite'
import { recordOpened, recordSoundLoss } from '../../composables/useSoundLosses'
import { useWatchPlaces } from '../../composables/useWatchPlaces'
import { leavingFamily } from '../../utils/leavingFamily'
import { lockedPhone } from '../../utils/lockedPhone'
import { useLostSoundRing } from '../../composables/useLostSoundRing'
import { notificationsHere } from '../../utils/nativeMonitorAudio'
import { loudLabel, roomStatus, type RoomReport } from '../../utils/roomStatus'
import { formatClockTime } from '../../utils/time'
import RoomControl from './RoomControl.vue'
import RoomPicture from './RoomPicture.vue'
import RoomStrip from './RoomStrip.vue'
import SnapshotButton from './SnapshotButton.vue'
import TalkButton from './TalkButton.vue'

// One of two rooms on screen together. It owns everything about its room: the
// connection, the check that sound arrives and the warning, so nothing that
// happens to the other room reaches it.

const props = defineProps<{
  nursery: NurseryChoice
  /** Its iPad is known not to be connected. */
  off: boolean
  lastSeenAt?: string | null
  /** The parent wants to hear this room. */
  chosen: boolean
  /** iPhone app: go on with the phone locked. */
  backgroundSound?: boolean
  pictureFilter?: string
  size: 'half' | 'large' | 'small'
  /** Rooms not on screen, to show here instead. */
  others: readonly NurseryChoice[]
  /** Which of the two rooms this is, so their alarms sound different. */
  place: number
}>()
const emit = defineEmits<{
  /** The picture was tapped. */
  resize: []
  replace: [nursery: NurseryChoice]
  /** The room is gone and the parent has seen it. */
  dismiss: []
  /** This device lost access to the family. */
  refused: []
  report: [value: RoomReport]
  /** The parent mutes it, or wants to hear it again. */
  choose: [hear: boolean]
}>()

// 1: a picture this size needs no more than one pixel per CSS pixel to be
// clear, and the stream is billed by its size.
const viewer = useMonitorViewer({ nursery: props.nursery, pixelDensity: 1 })
const browserWatch = viewer.nativeAudio ? null : useRoomWatch(viewer)
const roomWatch = browserWatch ?? useNativeRoomWatch(viewer)
if (browserWatch) {
  const room = props.nursery.id
  const heardOrClosed = recordOpened(room)
  watch(browserWatch.everReceived, heardOrClosed, { flush: 'sync' })
  onBeforeUnmount(heardOrClosed)
  watch(browserWatch.gap, gap => { if (gap) recordSoundLoss({ room, ...gap }) }, { flush: 'sync' })
}

watch(() => props.chosen, chosen => viewer.setMuted(!chosen), { immediate: true })
// Before it connects, so native never starts with another choice than the page shows.
if (viewer.nativeAudio) watch(() => props.backgroundSound, enabled => viewer.setBackgroundSound(enabled), { immediate: true })
void viewer.connect()

const name = computed(() => viewer.nurseryName.value ?? props.nursery.displayName)
const gone = computed(() => viewer.nurseryUnavailable.value)
// The watch looks once a second; a track or connection that ends counts at once.
// Native sound has a connection of its own, whatever happens to the picture's.
const arriving = computed(() => roomWatch.arriving.value &&
  (viewer.nativeAudio || (viewer.state.value === 'connected' && viewer.soundAvailable.value)))
/** iPhone app: nothing is listening to this room, so nothing would sound its alarm. */
const stopped = computed(() => !gone.value && (viewer.nativeAudioStopped.value || Boolean(viewer.nativeError.value)))
const status = computed(() => roomStatus({
  state: viewer.state.value,
  off: props.off,
  lastSeenAt: props.lastSeenAt,
  capture: viewer.nurseryCapture.value,
  picture: viewer.picture.value,
  sound: arriving.value,
  microphone: roomWatch.microphone.value,
  speaker: !props.chosen ? 'muted' : viewer.audioBlocked.value ? viewer.soundHold.value ? 'interrupted' : 'blocked' : 'playing',
  heardBefore: roomWatch.everReceived.value,
  talks: viewer.talks.value
}))
// Over the home Wi-Fi at once, on LiveKit once its sound is or was here and may play,
// also when the tap comes during a loss: the alarm watches too, heard or not, through
// every retry. Never in the iPhone app, whose sound is LiveKit's and whose alarm is native.
const alarmOn = ref(false)
watch([viewer.homeStreaming, viewer.state, viewer.soundAvailable, viewer.audioBlocked, () => props.chosen, roomWatch.everReceived], ([home, state, sound, held, chosen, received]) => {
  if (state === 'away') alarmOn.value = false
  else if (!viewer.nativeAudio && (home || ((received || (state === 'connected' && sound)) && (!held || !chosen)))) alarmOn.value = true
}, { immediate: true })
/** It never got to the room, says so, and has stopped trying. */
const away = computed(() => viewer.state.value === 'away')
const ended = computed(() => gone.value || away.value || viewer.error.value === viewer.accessRemovedMessage)
const alarm = useRoomAlarm({ on: alarmOn, lostSince: roomWatch.lostSince, goneSince: roomWatch.goneSince, everReal: roomWatch.everReal, ended, silentHere: roomWatch.silentHere, place: props.place })
const alarmReport = computed(() => ended.value || alarm.quiet.value ? 'off' : !alarmOn.value ? viewer.audioBlocked.value && props.chosen ? 'blocked' : 'waiting' : alarm.unable.value ? 'unable' : alarm.blocked.value ? 'blocked' : 'ready')
/** In a browser: no sound since a moment ago, too short for the alarm. */
const quiet = computed(() => alarmOn.value && !ended.value && !stopped.value && !roomWatch.lostSince.value ? roomWatch.quietFor.value : null)
const warning = computed(() => stopped.value ? `${name.value}: not listening${leavingFamily.value ? '' : '. Starting it again…'}` : roomWatch.lostSince.value && ((!gone.value && !away.value) || alarm.ringing.value)
  ? `${roomWatch.everReceived.value ? 'No sound' : 'Nothing heard'} from ${name.value} since ${formatClockTime(roomWatch.lostSince.value as Date)}`
  : quiet.value !== null
    ? `No sound from ${name.value}`
    : null)
const soundBack = computed(() => alarmOn.value && !warning.value ? roomWatch.wasQuietFor.value : null)
const noPicture = useNoPictureReason(viewer, {
  // Native counts a room it can't play during a call as arriving: that isn't the room's fault.
  arriving: computed(() => viewer.nativeAudio ? viewer.nativeStatus.value?.nurseryPresent === true : roomWatch.arriving.value),
  lost: computed(() => stopped.value || roomWatch.lostSince.value !== null)
})

// Heard means it: chosen, not held back by the browser, really arriving, and
// from a microphone known to work.
const blocked = computed(() => stopped.value || (!away.value && props.chosen && viewer.audioBlocked.value))
const playing = computed(() => props.chosen && !viewer.audioBlocked.value && arriving.value)
const checked = computed(() => roomWatch.microphone.value === 'live')
/** For its mute switch, which stays once its sound has started here: nothing may move under a finger while it is lost. */
const muted = computed(() => {
  if (gone.value || stopped.value || away.value) return null
  if (!props.chosen) return true
  if (blocked.value && !viewer.soundHold.value) return null
  return playing.value || roomWatch.everReceived.value ? false : null
})
const notificationsOff = computed(() => viewer.nativeStatus.value?.notificationsAllowed === false && !stopped.value && !gone.value)
const loud = computed(() => viewer.nativeStatus.value?.loud === true && arriving.value && !stopped.value && !gone.value)
const localNetworkOff = computed(() => viewer.nativeStatus.value?.localNetworkBlocked === true && !stopped.value && !gone.value)
const notifications = computed(() => stopped.value || gone.value ? undefined : notificationsHere(viewer.nativeStatus.value))
const { quiet: ringQuiet } = useLostSoundRing()
const locked = computed(() => !viewer.nativeAudio ? undefined : stopped.value || gone.value ? 'unsure' : lockedPhone(viewer.nativeStatus.value, ringQuiet.value === null))
const ringSetting = computed(() => viewer.nativeStatus.value?.lostSoundRing !== undefined)
watch([playing, checked, blocked, viewer.soundHold, stopped, gone, notificationsOff, localNetworkOff, alarmReport, ringSetting, notifications, locked, alarm.waitsForTap, loud], () => emit('report', {
  playing: playing.value, checked: checked.value, blocked: blocked.value, hold: viewer.soundHold.value, stopped: stopped.value, gone: gone.value, notificationsOff: notificationsOff.value, localNetworkOff: localNetworkOff.value, alarm: alarmReport.value, ringSetting: ringSetting.value, notifications: notifications.value, locked: locked.value, ringsOnTap: alarm.waitsForTap.value, loud: loud.value
}), { immediate: true })

watch(() => viewer.error.value === viewer.accessRemovedMessage, refused => { if (refused) emit('refused') })

const pick = (event: Event): void => {
  const select = event.target as HTMLSelectElement
  const next = props.others.find(room => room.id === select.value)
  select.value = ''
  if (next) emit('replace', { id: next.id, displayName: next.displayName })
}

// Both straight from the tap, while the browser still counts it as one.
const enableAudio = (): Promise<void> => {
  alarm.unlock()
  return viewer.enableAudio().catch(() => undefined)
}
/** Of what is heard here. */
const soundLevel = async (): Promise<number | null> => playing.value && checked.value && !stopped.value ? viewer.soundLevel() : null
defineExpose({ enableAudio, soundLevel, roomId: computed(() => props.nursery.id), cantStart: viewer.nativeCantStart })
const tapMute = (): void => {
  if (props.chosen) return emit('choose', false)
  emit('choose', true)
  if (!viewer.nativeAudio) void enableAudio()
}
const { alerts } = useWatchPlaces()
const { canAdd } = useFamilyRooms()
const picture = ref<InstanceType<typeof RoomPicture> | null>(null)
</script>

<template>
  <section class="room-tile" :class="[`room-tile--${size}`, { 'room-tile--warning': warning || gone || away || viewer.picture.value === 'frozen' }]" :aria-label="name">
    <audio :ref="element => viewer.setAudioElement(element as HTMLAudioElement | null)" autoplay />
    <Teleport :to="alerts ?? 'body'" :disabled="!alerts">
      <!-- Stop is part of the alert, so that the start of the ring is announced. -->
      <div v-if="warning || alarm.ringing.value" class="room-tile__alert" role="alert" data-testid="room-alert">
        <p v-if="warning">{{ warning }}<span v-if="quiet !== null" aria-hidden="true"> for {{ quiet }} s</span></p>
        <button v-if="alarm.ringing.value" class="room-tile__stop" :aria-label="`Stop ${name} alarm`" @click="alarm.stop">Stop</button>
      </div>
      <div v-else-if="soundBack" class="room-tile__alert room-tile__alert--back" role="status" data-testid="room-alert">
        <p>{{ name }}: sound is back after {{ soundBack }} s</p>
      </div>
    </Teleport>
    <RoomStrip :room="gone ? null : nursery.id" :name="name" :status="loudLabel(status.label, loud)" :tone="status.tone" :muted="muted" @mute="tapMute">
      <!-- First, so that only the name gets wider when it leaves, and nothing else moves under a finger. -->
      <SnapshotButton v-if="!gone" :viewer="viewer" :name="name" @save="picture?.save()" />
      <label v-if="others.length" class="room-tile__pick">
        <span class="room-tile__pick-word" aria-hidden="true">Change</span>
        <svg class="room-tile__pick-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 7h13l-3.5-3.5M17 13H4l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
        <select :aria-label="`Show another room instead of ${name}`" @change="pick">
          <option value="" selected disabled>Change room</option>
          <option v-for="room in others" :key="room.id" :value="room.id">{{ room.displayName }}</option>
        </select>
      </label>
    </RoomStrip>
    <div v-if="gone" class="room-tile__words" role="alert">
      <p>{{ viewer.error.value }}</p>
      <button class="room-tile__button" @click="emit('dismiss')">OK, show one room</button>
    </div>
    <template v-else>
      <RoomPicture v-show="viewer.videoAvailable.value" ref="picture" class="room-tile__picture" :viewer="viewer" :name="name" :large="size === 'large'" :filter="pictureFilter" @resize="emit('resize')" />
      <div v-if="!viewer.videoAvailable.value" class="room-tile__words" role="status">
        <template v-if="noPicture">
          <p class="room-tile__reason-title">{{ noPicture.title }}</p>
          <p>{{ noPicture.detail }}</p>
          <button v-if="noPicture.tryAgain" class="room-tile__button" :aria-label="`Try ${name} again`" @click="viewer.tryAgain()">Try again</button>
          <button v-if="noPicture.reconnect && canAdd" class="room-tile__button" :aria-label="`Reconnect the iPad of ${name}`" @click="reconnectIPad(noPicture.reconnect)">Reconnect its iPad</button>
        </template>
      </div>
      <TalkButton v-if="!away" :viewer="viewer" :name="name" />
      <RoomControl v-if="!away" :viewer="viewer" :name="name" />
    </template>
  </section>
</template>

<style scoped>
/* As high as its words need; pictures share what is left. */
.room-tile { @apply relative flex min-w-0 flex-col overflow-hidden; flex: 1 0 auto; }
.room-tile--large { flex-grow: 5; }
.room-tile--warning::after { content: ''; @apply pointer-events-none absolute inset-0; box-shadow: inset 0 0 0 3px #dc2626; }
.room-tile__picture { flex: 1 1 0; min-height: 6rem; }
.room-tile__words { @apply flex flex-1 flex-col items-center justify-center gap-1 bg-black px-4 py-2 text-center text-sm text-white/85; min-height: 6rem; overflow-wrap: anywhere; }
.room-tile__reason-title { @apply font-semibold text-amber-300; }
.room-tile__button { @apply min-h-[2.75rem] rounded-full bg-blue-600 px-4 text-sm text-white; }
/* Its button beside it, so that two of these and a tap to listen fit a small phone. */
.room-tile__alert { @apply mx-auto flex w-full max-w-md items-center justify-center gap-3 rounded-xl bg-red-600 px-3 py-1.5 text-center text-base font-semibold leading-tight; overflow-wrap: anywhere; }
.room-tile__alert > p { @apply min-w-0; }
.room-tile__alert--back { @apply bg-amber-400 text-sm text-gray-900; }
.room-tile__stop { @apply min-h-[44px] shrink-0 rounded-full bg-white px-4 text-sm text-red-700; touch-action: manipulation; }
.room-tile__pick { @apply relative flex min-h-[2.75rem] shrink-0 items-center rounded-full bg-white/10 px-3 text-xs; }
.room-tile__pick select { @apply absolute inset-0 h-full w-full cursor-pointer opacity-0; font-size: 16px; }
.room-tile__pick-icon { @apply hidden h-5 w-5; }
/* The room's name and whether it is heard need the line more. */
@container room-strip (max-width: 22rem) {
  .room-tile__pick-word { display: none; }
  .room-tile__pick-icon { display: block; }
}
.room-tile__pick:focus-within { outline: 2px solid #60a5fa; }
@media (orientation: landscape) {
  .room-tile { flex-basis: 0; }
}
@media (orientation: landscape) and (max-height: 500px) {
  .room-tile__pick { min-height: 1.75rem; }
  .room-tile__pick select { inset-block: calc((1.75rem - 44px) / 2); height: 44px; }
}
@media (orientation: landscape) and (max-height: 500px) {
  .room-tile__alert { @apply max-w-2xl py-1; }
}
/* As in WatchNotices.vue, and on every phone two of these have to fit. */
@media (max-width: 500px) { .room-tile__alert { font-size: min(1rem, 18px); } }
@media (max-width: 340px), (orientation: landscape) and (max-height: 380px) { .room-tile__alert { @apply gap-2 px-2; font-size: min(1rem, 15px); } .room-tile__stop { @apply px-3; font-size: min(.875rem, 14px); } }
</style>

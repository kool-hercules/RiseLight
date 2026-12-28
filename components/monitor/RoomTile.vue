<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { NurseryChoice } from '../../composables/useNurseries'
import { useMonitorViewer } from '../../composables/useMonitorViewer'
import { useNativeRoomWatch } from '../../composables/useNativeRoomWatch'
import { useRoomAlarm } from '../../composables/useRoomAlarm'
import { useNoPictureReason } from '../../composables/useNoPictureReason'
import { useRoomWatch } from '../../composables/useRoomWatch'
import { notificationsHere } from '../../utils/nativeMonitorAudio'
import { roomStatus, type RoomReport } from '../../utils/roomStatus'
import { formatClockTime } from '../../utils/time'
import type { ListenBoost } from '../../utils/listenBoost'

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
  boost: ListenBoost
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
}>()

// 1: a picture this size needs no more than one pixel per CSS pixel to be
// clear, and the stream is billed by its size.
const viewer = useMonitorViewer({ nursery: props.nursery, pixelDensity: 1 })
const roomWatch = viewer.nativeAudio ? useNativeRoomWatch(viewer) : useRoomWatch(viewer)

watch(() => props.chosen, chosen => viewer.setMuted(!chosen), { immediate: true })
watch(() => props.boost, boost => viewer.setListenBoost(boost))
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
  speaker: !props.chosen ? 'muted' : viewer.audioBlocked.value ? 'blocked' : 'playing',
  heardBefore: roomWatch.everReceived.value
}))
// Over the home Wi-Fi at once, on LiveKit once its sound is here and may play:
// the alarm watches too, heard or not, through every retry. Never in the iPhone
// app, whose sound is LiveKit's and whose alarm is native.
const alarmOn = ref(false)
watch([viewer.homeStreaming, viewer.state, viewer.soundAvailable, viewer.audioBlocked, () => props.chosen], ([home, state, sound, held, chosen]) => {
  if (!viewer.nativeAudio && (home || (state === 'connected' && sound && (!held || !chosen)))) alarmOn.value = true
}, { immediate: true })
const ended = computed(() => gone.value || viewer.error.value === viewer.accessRemovedMessage)
const alarm = useRoomAlarm({ on: alarmOn, lostSince: roomWatch.lostSince, goneSince: roomWatch.goneSince, ended, place: props.place })
const alarmReport = computed(() => !alarmOn.value || ended.value || alarm.quiet.value ? 'off' : alarm.unable.value ? 'unable' : alarm.blocked.value ? 'blocked' : 'ready')
/** In a browser: no sound since a moment ago, too short for the alarm. */
const quiet = computed(() => alarmOn.value && !ended.value && !stopped.value && !roomWatch.lostSince.value ? roomWatch.quietFor.value : null)
const warning = computed(() => stopped.value ? `${name.value}: not listening` : roomWatch.lostSince.value && (!gone.value || alarm.ringing.value)
  ? `${name.value}: ${roomWatch.everReceived.value ? 'no sound' : 'nothing heard'} since ${formatClockTime(roomWatch.lostSince.value as Date)}`
  : quiet.value !== null
    ? `${name.value}: no sound`
    : null)
const soundBack = computed(() => alarmOn.value && !warning.value ? roomWatch.wasQuietFor.value : null)
const noPicture = useNoPictureReason(viewer, {
  // Native counts a room it can't play during a call as arriving: that isn't the room's fault.
  arriving: computed(() => viewer.nativeAudio ? viewer.nativeStatus.value?.nurseryPresent === true : roomWatch.arriving.value),
  lost: computed(() => stopped.value || roomWatch.lostSince.value !== null)
})

// Old, or never came although the track did. A tap may start it again.
const pictureStuck = computed(() => viewer.state.value === 'connected' && ['frozen', 'missing'].includes(viewer.picture.value))

// Heard means it: chosen, not held back by the browser, really arriving, and
// from a microphone known to work.
const blocked = computed(() => stopped.value || (props.chosen && viewer.audioBlocked.value))
const playing = computed(() => props.chosen && !viewer.audioBlocked.value && arriving.value)
const checked = computed(() => roomWatch.microphone.value === 'live')
const hearing = computed(() => playing.value && checked.value)
const soundLabel = computed(() => {
  if (stopped.value) return 'Tap to hear'
  if (!props.chosen) return 'Muted'
  if (blocked.value) return 'Tap to hear'
  if (!playing.value) return 'No sound'
  return checked.value ? 'Sound on' : 'Playing'
})
const notificationsOff = computed(() => viewer.nativeStatus.value?.notificationsAllowed === false && !stopped.value && !gone.value)
const localNetworkOff = computed(() => viewer.nativeStatus.value?.localNetworkBlocked === true && !stopped.value && !gone.value)
const notifications = computed(() => stopped.value || gone.value ? undefined : notificationsHere(viewer.nativeStatus.value))
const ringSetting = computed(() => viewer.nativeStatus.value?.lostSoundRing !== undefined)
watch([playing, checked, blocked, stopped, gone, notificationsOff, localNetworkOff, alarmReport, ringSetting, notifications], () => emit('report', {
  playing: playing.value, checked: checked.value, blocked: blocked.value, stopped: stopped.value, gone: gone.value, notificationsOff: notificationsOff.value, localNetworkOff: localNetworkOff.value, alarm: alarmReport.value, ringSetting: ringSetting.value, notifications: notifications.value
}), { immediate: true })

watch(() => viewer.error.value === viewer.accessRemovedMessage, refused => { if (refused) emit('refused') })

// The picture's own shape, so the element is exactly as big as the picture and
// LiveKit is never asked for more than is shown.
const video = ref<HTMLVideoElement | null>(null)
const ratio = ref(16 / 9)
const onPictureSize = (): void => {
  if (video.value?.videoWidth && video.value.videoHeight) ratio.value = video.value.videoWidth / video.value.videoHeight
}

// Enlarged, the picture can be wider or taller than its place: start in the middle.
const frame = ref<HTMLElement | null>(null)
watch([() => props.size, ratio], async () => {
  await nextTick()
  const element = frame.value
  if (!element) return
  element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2
  element.scrollTop = (element.scrollHeight - element.clientHeight) / 2
})

const pick = (event: Event): void => {
  const select = event.target as HTMLSelectElement
  const next = props.others.find(room => room.id === select.value)
  select.value = ''
  if (next) emit('replace', { id: next.id, displayName: next.displayName })
}

const stuckLabel = computed(() => viewer.picture.value === 'frozen' ? 'Picture frozen' : 'No picture')
const tapPicture = (): void => {
  viewer.resumePicture()
  emit('resize')
}

// Both straight from the tap, while the browser still counts it as one.
const enableAudio = (): Promise<void> => {
  alarm.unlock()
  return viewer.enableAudio().catch(() => undefined)
}
defineExpose({ enableAudio })
</script>

<template>
  <section class="room-tile" :class="[`room-tile--${size}`, { 'room-tile--choice': others.length, 'room-tile--told': soundBack || pictureStuck, 'room-tile--warning': warning || gone || viewer.picture.value === 'frozen' }]" :aria-label="name">
    <button
      class="room-tile__picture"
      :aria-label="size === 'large' ? `Make ${name} smaller` : `Enlarge ${name}`"
      :aria-expanded="size === 'large'"
      @click="tapPicture"
    >
      <span ref="frame" class="room-tile__frame">
        <video
          :ref="element => { video = element as HTMLVideoElement | null; viewer.setVideoElement(video) }"
          class="room-tile__video"
          :class="{ 'room-tile__video--hidden': !viewer.videoAvailable.value, 'room-tile__video--stuck': pictureStuck }"
          :style="{ '--ratio': ratio, filter: pictureFilter }"
          autoplay
          playsinline
          muted
          @loadedmetadata="onPictureSize"
          @resize="onPictureSize"
        />
      </span>
    </button>
    <audio :ref="element => viewer.setAudioElement(element as HTMLAudioElement | null)" autoplay />

    <header class="room-tile__header">
      <span class="room-tile__title">
        <span class="room-tile__name">{{ name }}</span>
        <span class="room-tile__status" role="status">
          <span class="room-tile__dot" :class="`room-tile__dot--${status.tone}`" aria-hidden="true" />{{ status.label }}
        </span>
      </span>
      <span v-if="!gone" class="room-tile__sound" :class="{ 'room-tile__sound--on': hearing }">{{ soundLabel }}</span>
    </header>

    <div v-if="gone" class="room-tile__gone" role="alert">
      <p>{{ viewer.error.value }}</p>
      <button v-if="alarm.ringing.value" class="room-tile__stop" @click="alarm.stop">Stop {{ name }} alarm</button>
      <button class="room-tile__button" @click="emit('dismiss')">OK, show one room</button>
    </div>
    <div v-else-if="noPicture && size !== 'small'" class="room-tile__reason" role="status">
      <p class="room-tile__reason-title">{{ noPicture.title }}</p>
      <p>{{ noPicture.detail }}</p>
    </div>
    <div v-if="!gone" class="room-tile__notices">
      <button v-if="pictureStuck" class="room-tile__retry" :aria-label="`${name}: ${stuckLabel}. Try again`" @click="viewer.resumePicture">{{ stuckLabel }}. <u>Try again</u></button>
      <p v-if="warning" class="room-tile__warning" role="alert">{{ warning }}<span v-if="quiet !== null" aria-hidden="true"> for {{ quiet }} s</span></p>
      <p v-else-if="soundBack" class="room-tile__back" role="status">{{ name }}: sound is back after {{ soundBack }} s</p>
      <button v-if="alarm.ringing.value" class="room-tile__stop" @click="alarm.stop">Stop {{ name }} alarm</button>
    </div>

    <label v-if="others.length && size !== 'small'" class="room-tile__pick">
      <span aria-hidden="true">Change room</span>
      <select :aria-label="`Show another room instead of ${name}`" @change="pick">
        <option value="" selected disabled>Change room</option>
        <option v-for="room in others" :key="room.id" :value="room.id">{{ room.displayName }}</option>
      </select>
    </label>
  </section>
</template>

<style scoped>
.room-tile { @apply relative flex flex-col min-w-0 overflow-hidden rounded-2xl bg-black; flex: 1 1 0; container-type: size; min-height: 8rem; }
/* Its words stand under each other, and always fit: the page scrolls instead. */
.room-tile--warning, .room-tile--told { min-height: 12rem; }
.room-tile--large { flex-grow: 4; }
.room-tile--small { flex-grow: 1; }
/* Over the picture, which would hide it. */
.room-tile--warning::after { content: ''; @apply absolute inset-0 rounded-2xl pointer-events-none; box-shadow: inset 0 0 0 3px #dc2626; }
.room-tile__picture { @apply absolute inset-0 w-full h-full; touch-action: manipulation; }
.room-tile__picture:focus-visible { outline: 2px solid #60a5fa; outline-offset: -4px; }
.room-tile__frame { @apply absolute inset-0 flex overflow-hidden; container-type: size; }
.room-tile--large .room-tile__frame { @apply overflow-auto; scrollbar-width: none; }
/* The whole picture, as large as fits. */
.room-tile__video { @apply m-auto shrink-0 max-w-none; --fit: min(100cqw, 100cqh * var(--ratio)); width: var(--fit); aspect-ratio: var(--ratio); }
/* Enlarged: fills its place, up to twice the size that fits; drag to see the edges. */
.room-tile--large .room-tile__video { width: min(max(100cqw, 100cqh * var(--ratio)), var(--fit) * 2); }
.room-tile__video--hidden { visibility: hidden; }
.room-tile__header { @apply relative shrink-0 flex items-start justify-between gap-2 p-2 pointer-events-none; }
.room-tile__title { @apply min-w-0 rounded-xl bg-black/65 px-3 py-1.5; }
.room-tile__name { @apply block truncate text-sm font-semibold; }
.room-tile__status { @apply flex items-center gap-1.5 text-xs text-white/85; }
.room-tile__dot { @apply w-2 h-2 shrink-0 rounded-full; }
.room-tile__dot--good { @apply bg-green-500; }
.room-tile__dot--waiting { @apply bg-amber-500; }
.room-tile__dot--bad { @apply bg-red-500; }
.room-tile__sound { @apply shrink-0 rounded-full bg-black/65 px-3 py-1.5 text-xs text-white/85; }
.room-tile__sound--on { @apply bg-white text-gray-900 font-semibold; }
.room-tile__video--stuck { opacity: .45; }
.room-tile__notices { @apply relative mt-auto shrink-0 flex flex-col items-center gap-1 px-2 pb-2 pointer-events-none; }
.room-tile__warning { @apply max-w-full rounded-xl bg-red-600 px-3 py-1.5 text-center text-sm font-semibold; overflow-wrap: anywhere; }
.room-tile__back { @apply max-w-full rounded-xl bg-amber-400 px-3 py-1.5 text-center text-sm font-semibold text-gray-900; }
.room-tile__stop { @apply max-w-full min-h-[2.75rem] truncate rounded-full bg-white px-5 text-sm font-semibold text-red-700 pointer-events-auto; touch-action: manipulation; }
.room-tile__retry { @apply max-w-full min-h-[2.75rem] rounded-xl bg-red-600 px-3 text-sm font-semibold pointer-events-auto; touch-action: manipulation; }
.room-tile__gone { @apply relative flex flex-1 flex-col items-center justify-center gap-3 px-4 pb-2 text-center text-sm text-red-200; }
.room-tile__reason { @apply relative flex flex-1 min-h-0 flex-col items-center justify-center gap-1 px-4 pb-2 text-center text-sm text-white/85 pointer-events-none; }
.room-tile__reason-title { @apply font-semibold text-amber-300; }
.room-tile--choice .room-tile__reason { @apply pt-8; }
/* On a small phone only what to do fits; the status line above says what is wrong. */
@container (max-height: 230px) {
  .room-tile__reason { @apply px-3 py-0 text-xs; }
  .room-tile--warning .room-tile__reason { @apply hidden; }
  .room-tile__reason-title, .room-tile--choice .room-tile__reason { @apply hidden; }
  .room-tile__warning { @apply py-1 text-xs; }
}
.room-tile__button { @apply h-11 rounded-full bg-blue-600 px-4 text-sm text-white; }
.room-tile__pick { @apply absolute right-2 top-11 rounded-full bg-black/65 px-3 py-2 text-xs; }
.room-tile__pick select { @apply absolute inset-0 w-full h-full opacity-0 cursor-pointer; font-size: 16px; }
.room-tile__pick:focus-within { outline: 2px solid #60a5fa; }
</style>

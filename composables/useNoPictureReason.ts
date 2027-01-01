import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { MonitorConnectionState } from '../types/monitor'
import type { OutOfReach } from '../utils/direct/homeOnly'
import { timeAgo, type CaptureReport } from '../utils/nurseryStatus'
import { outOfReachWords } from '../utils/roomStatus'
import { useCallAgain } from './useCallAgain'
import { useMonitorCredential } from './useMonitorCredential'
import { useNurseries } from './useNurseries'

const SLOW_CAMERA_MS = 10_000
/** On top of the 3 seconds after which sound counts as stopped, so a short gap doesn't change the words. */
const NO_SOUND_MS = 5_000

/**
 * Why one room shows no picture, by its name, and what to do about it. Null
 * while there is a picture or nothing is known. One per room on screen. An iPad
 * that was called and doesn't come is called again meanwhile.
 * `sound`: what this phone gets, whatever the nursery says of its microphone.
 */
export const useNoPictureReason = (room: {
  state: Readonly<{ value: MonitorConnectionState }>
  videoAvailable: Readonly<{ value: boolean }>
  nurseryUnavailable: Readonly<{ value: boolean }>
  nurseryId: Readonly<{ value: string | null }>
  nurseryName: Readonly<{ value: string | null }>
  nurseryCapture: Readonly<{ value: CaptureReport | null }>
  outOfReach?: Readonly<{ value: OutOfReach | null }>
  homeOnly?: Readonly<{ value: boolean }>
}, sound: {
  arriving: Readonly<{ value: boolean }>
  /** The alarm is on. */
  lost: Readonly<{ value: boolean }>
}) => {
  const nurseries = useNurseries()
  const credentials = useMonitorCredential()
  const waiting = computed(() => room.state.value === 'connected' && !room.videoAvailable.value && !room.nurseryUnavailable.value)
  /** The room whose picture is taking long. */
  const slowRoom = ref<string | null>(null)
  const slow = ref(false)
  const listed = computed(() => nurseries.stale.value ? undefined : nurseries.list.value?.nurseries.find(item => item.id === room.nurseryId.value))
  /** Outside LiveKit when last seen, so it was called and has to come first. */
  const called = computed(() => Boolean(listed.value?.asleep || listed.value?.returning))
  let timer: ReturnType<typeof setTimeout> | null = null
  watch([waiting, () => room.nurseryId.value], ([isWaiting, id]) => {
    if (timer) clearTimeout(timer)
    slow.value = false
    slowRoom.value = null
    timer = isWaiting ? setTimeout(() => {
      slow.value = true
      slowRoom.value = id
      // Where is it now? It may be off, or there and waiting for a tap.
      if (called.value) void nurseries.refresh(credentials.credential.value).catch(() => undefined)
    }, SLOW_CAMERA_MS) : null
  }, { immediate: true })
  useCallAgain({
    room: () => slowRoom.value === room.nurseryId.value ? slowRoom.value : null,
    away: () => called.value,
    credential: () => credentials.credential.value
  })
  const noSound = ref(false)
  let soundTimer: ReturnType<typeof setTimeout> | null = null
  watch([sound.arriving, () => room.nurseryId.value], ([isArriving]) => {
    if (soundTimer) clearTimeout(soundTimer)
    noSound.value = false
    soundTimer = isArriving ? null : setTimeout(() => { noSound.value = true }, NO_SOUND_MS)
  }, { immediate: true })
  // A moment of sound doesn't end the alarm.
  const soundLost = computed(() => sound.lost.value || noSound.value)
  onBeforeUnmount(() => { for (const pending of [timer, soundTimer]) if (pending) clearTimeout(pending) })

  return computed<{ title: string; detail: string; /** The iPad may have lost its setup: this room, to give it back. */ reconnect?: string; /** This phone has stopped trying, until someone asks it to. */ tryAgain?: true } | null>(() => {
    if (room.state.value === 'away') return { ...outOfReachWords(room.outOfReach?.value ?? 'away', room.nurseryName.value ?? 'the nursery'), tryAgain: true }
    if (!waiting.value) return null
    const name = room.nurseryName.value ?? 'The nursery'
    // Without LiveKit an iPad that can't stream has no other way to say so than the list.
    const capture = room.nurseryCapture.value ?? (room.homeOnly?.value ? listed.value?.capture ?? null : null)
    if (capture === 'ask') {
      return { title: `${name} needs someone to tap Allow`, detail: 'No picture or sound until then.' }
    }
    if (capture === 'blocked') {
      return { title: `${name} needs camera permission`, detail: 'On that device, tap the screen, then tap Allow camera and microphone.' }
    }
    if (capture === 'camera-blocked') {
      return { title: `No picture from ${name}`, detail: `Its camera is blocked, ${soundLost.value ? 'and no sound arrives either' : 'but its microphone is working'}. On that device, tap the screen, then tap Allow camera and microphone.` }
    }
    if (capture === 'camera') {
      return { title: `No picture from ${name}`, detail: `Its camera isn't working, ${soundLost.value ? 'and no sound arrives either' : 'but its microphone is'}. Check that device.` }
    }
    if (capture === 'failed') {
      return { title: `No picture or sound from ${name}`, detail: "Its camera or microphone isn't working. Check that device." }
    }
    const nursery = listed.value
    if (nursery?.online === false) {
      return { title: `${name} is off`, detail: `${nursery.lastSeenAt ? `Last seen ${timeAgo(nursery.lastSeenAt)}. ` : ''}Open RiseLight on its iPad, in the browser you set up. If it isn’t set up there any more, reconnect it.`, reconnect: nursery.id }
    }
    if (slow.value && called.value) {
      return { title: `${name} isn't answering`, detail: 'It was called and should have started by now. Check that RiseLight is open on that device and that it has internet.' }
    }
    if (slow.value) {
      return { title: `${name} hasn't started its camera`, detail: 'Look at that device: it may be asking to use the camera and microphone.' }
    }
    return null
  })
}

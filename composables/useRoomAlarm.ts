import { onBeforeUnmount, readonly, ref, watch } from 'vue'
import { holdListenContext, listenContextPlays, releaseListenContext, resumeListenContext } from '../utils/listenContext'
import { createAlarmRule, ring } from '../utils/roomAlarm'

const LOOK_EVERY_MS = 1_000

/**
 * One room's audible alarm. It plays through the context the rooms are heard
 * through, so the tap that turns sound on unlocks it, but past every volume and
 * mute. Only an open page can ring: nothing here works once it is closed or the
 * device sleeps. Does nothing at all until `on`.
 */
export const useRoomAlarm = (room: {
  /** Once on, it should stay on for as long as the room is watched. */
  on: Readonly<{ value: boolean }>
  /** Since when nothing has been heard (useRoomWatch). */
  lostSince: Readonly<{ value: unknown }>
  /** The family ended this phone's view of the room, which the page explains: no reason to start ringing. */
  ended: Readonly<{ value: boolean }>
  /** Which room on screen: 0 or 1. */
  place: number
}) => {
  const ringing = ref(false)
  /** The browser would not let it sound now. */
  const blocked = ref(false)
  /** This browser has nothing to ring with, whatever is tapped. */
  const unable = ref(false)
  const holder = {}
  let context: AudioContext | null = null
  let silence: (() => void) | null = null
  let rule = createAlarmRule(Date.now())
  let timer: ReturnType<typeof setInterval> | null = null

  const sync = (): void => {
    blocked.value = room.on.value && context !== null && !listenContextPlays()
    unable.value = room.on.value && context === null
    if (ringing.value && context && !silence) silence = ring(context, room.place)
    if (!ringing.value && silence) {
      silence()
      silence = null
    }
  }
  /** Call it from a tap. */
  const unlock = (): void => {
    if (!context || listenContextPlays()) return
    void resumeListenContext().finally(sync)
  }
  const look = (): void => {
    ringing.value = rule.look(Boolean(room.lostSince.value) && (!room.ended.value || ringing.value), Date.now())
    // A call may have taken the sound away and given it back.
    if (ringing.value) unlock()
    sync()
  }
  const end = (): void => {
    if (!timer) return
    clearInterval(timer)
    timer = null
    document.removeEventListener('click', unlock, true)
    ringing.value = false
    sync()
    context = null
    blocked.value = unable.value = false
    releaseListenContext(holder)
  }

  watch(() => room.on.value, on => {
    if (!on) return end()
    if (timer) return
    context = holdListenContext(holder, sync)
    rule = createAlarmRule(Date.now())
    timer = setInterval(look, LOOK_EVERY_MS)
    // Any tap on the page will do, not only the one on Listen.
    document.addEventListener('click', unlock, true)
    unlock()
    sync()
  }, { immediate: true })
  onBeforeUnmount(end)

  return {
    ringing: readonly(ringing),
    blocked: readonly(blocked),
    unable: readonly(unable),
    unlock,
    stop: (): void => {
      rule.stop()
      ringing.value = false
      sync()
    }
  }
}

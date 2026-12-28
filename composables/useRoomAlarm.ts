import { onBeforeUnmount, readonly, ref, watch } from 'vue'
import { holdListenContext, listenContextPlays, releaseListenContext, resumeListenContext } from '../utils/listenContext'
import { createAlarmRule, GRACE_MS, ring } from '../utils/roomAlarm'
import { RING_AFTER_MS } from '../utils/soundEvidence'
import { useLostSoundRing } from './useLostSoundRing'

const LOOK_EVERY_MS = 1_000

/**
 * One room's audible alarm, for a loss that lasts 2 minutes. It plays through the context the rooms are heard
 * through, so the tap that turns sound on unlocks it, but past every volume and
 * mute. Only an open page can ring: nothing here works once it is closed or the
 * device sleeps. Does nothing at all until `on`, and never makes a sound where
 * nobody turned it on, or on a nursery (useLostSoundRing.ts).
 */
export const useRoomAlarm = (room: {
  /** Once on, it should stay on for as long as the room is watched. */
  on: Readonly<{ value: boolean }>
  /** Since when nothing has been heard, once that is told (useRoomWatch). */
  lostSince: Readonly<{ value: unknown }>
  /** Since when the room has been lost, moments of sound left out (useRoomWatch). */
  goneSince: Readonly<{ value: number | null }>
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
  /** It was turned on by a sound track that came late: the sound itself takes a moment longer. */
  const settling = ref(false)
  const here = useLostSoundRing()
  const holder = {}
  let context: AudioContext | null = null
  let silence: (() => void) | null = null
  let rule = createAlarmRule(Date.now())
  let timer: ReturnType<typeof setInterval> | null = null
  let began = 0
  let asking = false
  /** The loss the parent has stopped the alarm for: it doesn't ring again before steady sound has ended that one. */
  let stoppedFor: number | null = null

  const sync = (): void => {
    if (here.quiet.value) ringing.value = false
    const mayRing = room.on.value && !here.quiet.value
    blocked.value = mayRing && context !== null && !listenContextPlays()
    unable.value = mayRing && context === null
    if (!ringing.value && silence) {
      silence()
      silence = null
    }
  }
  /** The only way to a sound: asks anew, every time, whether it may. */
  const askThenRing = async (): Promise<void> => {
    if (asking) return
    asking = true
    // No answer never keeps a parent's alarm from ringing.
    await here.recheck().catch(() => undefined)
    asking = false
    if (!timer) return
    sync()
    if (ringing.value && context && !silence) silence = ring(context, room.place)
  }
  watch(here.quiet, sync, { flush: 'sync' })
  /** Call it from a tap. */
  const unlock = (): void => {
    if (!context || listenContextPlays()) return
    void resumeListenContext().finally(sync)
  }
  const look = (): void => {
    if (!room.lostSince.value || Date.now() - began >= GRACE_MS) settling.value = false
    const now = Date.now()
    const since = room.goneSince.value
    // Never counted from before this alarm was on: a first sound that comes late is no loss.
    const lost = since !== null && since !== stoppedFor && now - Math.max(since, began) >= RING_AFTER_MS
    ringing.value = rule.look(lost && (!room.ended.value || ringing.value), now)
    // A call may have taken the sound away and given it back.
    sync()
    if (ringing.value) unlock()
    void askThenRing()
  }
  const end = (): void => {
    if (!timer) return
    clearInterval(timer)
    timer = null
    document.removeEventListener('click', unlock, true)
    ringing.value = false
    sync()
    context = null
    blocked.value = unable.value = settling.value = false
    releaseListenContext(holder)
  }

  watch(() => room.on.value, on => {
    if (!on) return end()
    if (timer) return
    context = holdListenContext(holder, sync)
    began = Date.now()
    rule = createAlarmRule(began)
    settling.value = Boolean(room.lostSince.value)
    timer = setInterval(look, LOOK_EVERY_MS)
    void askThenRing()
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
    /** Why this device doesn't ring, whatever happens; null where it does. */
    quiet: here.quiet,
    settling: readonly(settling),
    unlock,
    stop: (): void => {
      stoppedFor = room.goneSince.value
      ringing.value = false
      sync()
    }
  }
}

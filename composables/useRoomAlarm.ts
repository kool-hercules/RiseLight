import { computed, onBeforeUnmount, readonly, ref, watch } from 'vue'
import { hasListenContext, holdListenContext, listenContextRuns, releaseListenContext, resumeListenContext } from '../utils/listenContext'
import { createAlarmRule, createElementRing, GRACE_MS, ring } from '../utils/roomAlarm'
import { RING_AFTER_MS } from '../utils/soundEvidence'
import { useLostSoundRing } from './useLostSoundRing'

const LOOK_EVERY_MS = 1_000

/**
 * One room's audible alarm, for a loss that lasts 2 minutes. It plays through the context the rooms are heard
 * through, so the tap that turns sound on unlocks it, but past every volume and
 * mute. Only an open page can ring: nothing here works once it is closed or the
 * device sleeps. Until `on` it only counts, and it never makes a sound where
 * nobody turned it on, or on a nursery (useLostSoundRing.ts).
 */
export const useRoomAlarm = (room: {
  /** Once on, it should stay on for as long as the room is watched. */
  on: Readonly<{ value: boolean }>
  /** Since when nothing has been heard, once that is told (useRoomWatch). */
  lostSince: Readonly<{ value: unknown }>
  /** Since when the room has been lost, moments of sound left out (useRoomWatch). */
  goneSince: Readonly<{ value: number | null }>
  /** Its sound was here before: a loss counts from its first moment, also one that began before this was on. */
  everReal: Readonly<{ value: boolean }>
  /** The family ended this phone's view of the room, which the page explains: no reason to start ringing. */
  ended: Readonly<{ value: boolean }>
  /** This device plays nothing of the room, so its Web Audio may not be heard either: the ring tries another way too. */
  silentHere?: Readonly<{ value: boolean }>
  /** Which room on screen: 0 or 1. */
  place: number
}) => {
  const ringing = ref(false)
  /** The ring is due, whether or not the browser lets it sound. */
  const due = ref(false)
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
  const second = createElementRing(room.place)
  // Looks from the start: it has to know whether the page was asleep just before the tap that turns this on.
  const rule = createAlarmRule(Date.now())
  /** Since when it is on. */
  let began: number | null = null
  /** The browser has let it sound since it is on. */
  let ready = false
  let asking = false
  /** The loss the parent has stopped the alarm for: it doesn't ring again before steady sound has ended that one. */
  let stoppedFor: number | null = null

  const sync = (): void => {
    if (here.quiet.value) ringing.value = false
    const mayRing = room.on.value && !here.quiet.value
    blocked.value = mayRing && context !== null && !listenContextRuns() && !second.sounds()
    unable.value = mayRing && context === null
    if (!ringing.value && silence) {
      silence()
      silence = null
    }
    if (!ringing.value) second.stop()
  }
  /** The only way to a sound: asks anew, every time, whether it may. */
  const askThenRing = async (): Promise<void> => {
    if (asking) return
    asking = true
    // No answer never keeps a parent's alarm from ringing.
    await here.recheck().catch(() => undefined)
    asking = false
    if (began === null) return
    sync()
    // Given to a context that never played, it would sound the moment a tap lets it, also after a sleep.
    if (ringing.value && context && !silence && (ready || !blocked.value)) silence = ring(context, room.place)
    if (ringing.value && room.silentHere?.value) {
      await second.start()
      sync()
    }
  }
  watch(here.quiet, sync, { flush: 'sync' })
  const resume = async (): Promise<void> => {
    if (!context || listenContextRuns()) return
    await resumeListenContext()
    sync()
  }
  /** Call it from a tap. What is due rings with it, not with the next look. */
  const unlock = (): void => {
    if (room.silentHere?.value && room.on.value && !here.quiet.value) void (ringing.value ? second.start().then(sync) : second.allow())
    if (!context || listenContextRuns()) return
    void resume().then(() => { if (began !== null && listenContextRuns()) look() })
  }
  const look = (): void => {
    const now = Date.now()
    const since = room.goneSince.value
    // A first sound that comes late is no loss: before it, only the time since this alarm is on counts.
    const from = room.everReal.value ? since : since !== null && began !== null ? Math.max(since, began) : null
    const lost = from !== null && since !== stoppedFor && now - from >= RING_AFTER_MS
    const rings = rule.look(lost && (!room.ended.value || ringing.value), now, ready)
    due.value = rings && (began === null ? hasListenContext() : context !== null)
    if (began === null) return
    if (!room.lostSince.value || now - began >= GRACE_MS) settling.value = false
    ringing.value = rings
    // A call may have taken the sound away and given it back.
    sync()
    ready ||= listenContextRuns()
    if (ringing.value) void resume()
    void askThenRing()
  }
  const end = (): void => {
    if (began === null) return
    began = null
    ready = false
    document.removeEventListener('click', unlock, true)
    ringing.value = false
    sync()
    context = null
    blocked.value = unable.value = settling.value = false
    second.close()
    releaseListenContext(holder)
  }

  watch(() => room.on.value, on => {
    if (!on) return end()
    if (began !== null) return
    context = holdListenContext(holder, sync)
    began = Date.now()
    settling.value = Boolean(room.lostSince.value) && !room.everReal.value
    void askThenRing()
    // Any tap on the page will do, not only the one on Listen.
    document.addEventListener('click', unlock, true)
    unlock()
    sync()
  }, { immediate: true })
  const timer = setInterval(look, LOOK_EVERY_MS)
  onBeforeUnmount(() => {
    clearInterval(timer)
    end()
  })

  return {
    /** Not while the browser holds it back: there is nothing to stop yet. */
    ringing: computed(() => ringing.value && !blocked.value),
    blocked: readonly(blocked),
    /** A tap would sound it. */
    waitsForTap: computed(() => due.value && !here.quiet.value && (began === null || blocked.value)),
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

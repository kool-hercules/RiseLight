import { computed, onBeforeUnmount, readonly, ref, watch } from 'vue'
import type { MonitorConnectionState } from '../types/monitor'
import { ARRIVAL_WINDOW_MS, createLossCount, createSoundEvidence, RING_AFTER_MS, STEADY_MS, STOPPED_AFTER_MS, WARN_AFTER_MS, type Microphone, type SoundReceived } from '../utils/soundEvidence'

/** What is known of a room's sound as it arrives here, played or not. */
export type Heard = 'live' | 'silent' | 'unknown' | 'none'

const LOOK_EVERY_MS = 1_000
/** A loss this long is still told after the sound is back, for whoever wasn't looking. */
const TOLD_AFTER_MS = 3_000
const TOLD_FOR_MS = 20_000

/**
 * Checks once a second that one room's sound is still arriving, heard or not.
 * Use it once per room: nothing here is shared, so one room's trouble can
 * neither set off nor hide another's.
 */
export const useRoomWatch = (room: {
  state: Readonly<{ value: MonitorConnectionState }>
  soundReceived: () => Promise<SoundReceived | null>
}) => {
  const evidence = createSoundEvidence()
  /** Sound is reaching this phone now, and not from a microphone known to be dead. */
  const arriving = ref(false)
  const microphone = ref<Microphone>('unknown')
  /** Since when nothing has been received, once that is long enough to warn about. */
  const lostSince = ref<Date | null>(null)
  /** Since when the room has been lost for the ring, which moments of sound don't start over (createLossCount). */
  const goneSince = ref<number | null>(null)
  /** It was received at some point since this view opened. */
  const everReceived = ref(false)
  /** And it was more than the zeros of a dead microphone, as far as this phone could tell. */
  const everReal = ref(false)
  /** For how many seconds there has been no sound, from the first moment; null while there is, or before the first. */
  const quietFor = ref<number | null>(null)
  /** For how many seconds there was none, for a while after it is back. */
  const wasQuietFor = ref<number | null>(null)
  /** The latest gap worth keeping in a list: no sound, or a page that was stopped and couldn't tell. */
  const gap = ref<{ kind: 'lost' | 'unchecked'; from: number; until: number | null } | null>(null)
  let quietSince: number | null = null
  let toldUntil = 0
  const loss = createLossCount(Date.now())
  let lastReceived = Date.now()
  // The same for what was really played here. It counts only once this device is
  // known to play nothing of what arrives, and then from the last sound it did
  // play, until sound has stayed. A room that is only quiet never gets there.
  const unheard = createLossCount(Date.now())
  let lastPlayed = Date.now()
  let playsSince: number | null = null
  const silentHere = ref(false)
  let lastLook = Date.now()
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const quiet = (now: number): void => {
    if (!everReceived.value) return
    quietSince ??= now
    wasQuietFor.value = null
    quietFor.value = Math.round((now - quietSince) / 1_000)
    if (now - quietSince >= TOLD_AFTER_MS && gap.value?.from !== quietSince) gap.value = { kind: 'lost', from: quietSince, until: null }
  }
  const soundBack = (now: number): void => {
    if (quietSince !== null && now - quietSince >= TOLD_AFTER_MS) {
      wasQuietFor.value = Math.round((now - quietSince) / 1_000)
      gap.value = { kind: 'lost', from: quietSince, until: now }
      toldUntil = now + TOLD_FOR_MS
    }
    quietSince = quietFor.value = null
    if (now >= toldUntil) wasQuietFor.value = null
  }
  // The connection knows before the next look does.
  watch(() => room.state.value, state => { if (state !== 'connected') quiet(Date.now()) }, { flush: 'sync' })

  const look = async (): Promise<void> => {
    // Reading the numbers may fail or hang with the connection; the clock must not wait for it.
    const sample = await Promise.race([
      room.soundReceived().catch(() => null),
      new Promise<null>(resolve => setTimeout(() => resolve(null), LOOK_EVERY_MS))
    ])
    if (stopped) return
    const now = Date.now()
    if (now - lastLook >= STOPPED_AFTER_MS) gap.value = { kind: 'unchecked', from: lastLook, until: now }
    lastLook = now
    evidence.record(room.state.value === 'connected' ? sample : null, now)
    microphone.value = evidence.microphone(now)
    arriving.value = evidence.isArriving(now) && microphone.value !== 'dead'
    loss.look(evidence.isReal(), now)
    goneSince.value = loss.since(now)
    // Not for the zeros a dead microphone sends for a while after a reconnect.
    if (evidence.isReal()) {
      lastReceived = now
      everReal.value = true
    }
    const speaker = room.state.value === 'connected' ? sample?.speaker : undefined
    const plays = evidence.isReal() && (speaker?.plays ?? true)
    unheard.look(plays, now)
    if (speaker?.silent) silentHere.value = true
    if (plays) {
      if (playsSince === null || now - lastPlayed > ARRIVAL_WINDOW_MS) playsSince = now
      lastPlayed = now
      if (now - playsSince >= STEADY_MS) silentHere.value = false
    }
    if (silentHere.value) goneSince.value = unheard.since(now)
    const last = silentHere.value ? lastPlayed : lastReceived
    if (arriving.value) everReceived.value = true
    if (arriving.value && (!silentHere.value || now - lastPlayed <= ARRIVAL_WINDOW_MS)) soundBack(now)
    else {
      quietSince ??= everReceived.value ? last : null
      quiet(now)
    }
    // Sound that comes and goes is told as lost too, once it would ring.
    const since = now - last >= WARN_AFTER_MS ? last : goneSince.value !== null && now - goneSince.value >= RING_AFTER_MS ? goneSince.value : null
    if (since === null) lostSince.value = null
    else if (lostSince.value?.getTime() !== since) lostSince.value = new Date(since)
    timer = setTimeout(look, LOOK_EVERY_MS)
  }
  void look()

  onBeforeUnmount(() => {
    stopped = true
    if (timer) clearTimeout(timer)
  })

  return {
    heard: computed<Heard>(() => microphone.value === 'dead' ? 'silent' : !arriving.value ? 'none' : microphone.value === 'live' ? 'live' : 'unknown'),
    arriving: readonly(arriving),
    microphone: readonly(microphone),
    lostSince: readonly(lostSince),
    goneSince: readonly(goneSince),
    everReceived: readonly(everReceived),
    everReal: readonly(everReal),
    /** Its sound arrives, or did, but this device plays none of it. */
    silentHere: readonly(silentHere),
    quietFor: readonly(quietFor),
    wasQuietFor: readonly(wasQuietFor),
    gap: readonly(gap)
  }
}

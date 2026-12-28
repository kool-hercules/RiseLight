import { computed, readonly, ref } from 'vue'
import { holdListenContext, listenContextPlays, releaseListenContext, resumeListenContext } from '../utils/listenContext'
import { noteRingNewsTold, readRingChoice, storeRingChoice, wasToldRingNews } from '../utils/lostSoundRing'
import { MonitorAudio, usesNativeMonitorAudio, type NativeMonitorAudioStatus } from '../utils/nativeMonitorAudio'
import { isNurseryHere } from '../utils/nurseryHere'
import { ringOnce } from '../utils/roomAlarm'
import { isStoredAsNursery } from './useMonitorCredential'

const SAMPLE_ANSWER_MS = 1_000
/** How long the page asks whether the sample was heard. */
const SAMPLE_TOLD_MS = 20_000

const ring = ref(false)
const nursery = ref(false)
/** False: storage refused it, so the choice ends with this page. */
const kept = ref(true)
const newsTold = ref(false)
/** What came of the latest sample, for a while. */
const sample = ref<'played' | 'blocked' | null>(null)
/** What storage said last; null until it has answered. */
let stored: ReturnType<typeof readRingChoice> = null
/** Counts the choices made on this page. */
let choice = 0

// The choice lives in memory. Only a new answer from storage changes it, which
// is another tab's choice: a read that fails, or storage that was cleared or
// was full, never turns off the ring someone counts on tonight.
const read = (): void => {
  const now = readRingChoice()
  if (now === null || now === stored) return
  const first = stored === null
  stored = now
  if (now === 'none' || (first && choice)) return
  ring.value = now === 'on'
  kept.value = true
}

/** Tells the iPhone app, which does the ringing there. Builds without the setting refuse, and ring as they always did. */
const tellApp = async (): Promise<void> => {
  if (!usesNativeMonitorAudio()) return
  // Unknown yet: the app keeps what it was told before.
  if (stored === null && !ring.value && !nursery.value) return
  try {
    // iOS may clear the web view's storage, and the app still knows: that must
    // not turn the ring off, unless it was chosen here meanwhile.
    if (stored === 'none' && !choice && (await MonitorAudio.getStatus()).lostSoundRing && !choice) {
      ring.value = true
      if (storeRingChoice(true)) stored = 'on'
    }
    await MonitorAudio.setLostSoundRing({ enabled: ring.value, nursery: nursery.value })
  } catch {
    // An older build.
  }
}

/** Why no alarm may sound on this device, or null where it may. A nursery's never does, whatever was chosen. */
const quiet = computed<'nursery' | 'off' | null>(() => nursery.value ? 'nursery' : ring.value ? null : 'off')

const recheck = async (): Promise<void> => {
  const before = `${ring.value}${nursery.value}`
  read()
  nursery.value = await isNurseryHere(async () => isStoredAsNursery()) ?? nursery.value
  if (`${ring.value}${nursery.value}` !== before) void tellApp()
}

/** Three beeps, once, so the parent knows this browser lets them through. Call it from a tap. */
const playSample = async (current: number): Promise<void> => {
  const wanted = (): boolean => current === choice && quiet.value === null
  if (usesNativeMonitorAudio()) {
    const { played } = await MonitorAudio.playRingSample().catch(() => ({ played: false }))
    if (wanted()) sample.value = played ? 'played' : 'blocked'
    return
  }
  const holder = {}
  const context = holdListenContext(holder, () => undefined)
  try {
    // Asked before anything is awaited, while the browser still counts the tap.
    const resumed = resumeListenContext()
    await Promise.race([resumed, new Promise(resolve => setTimeout(resolve, SAMPLE_ANSWER_MS))])
    // Never next to the baby: another tab may have made this a nursery.
    await recheck().catch(() => undefined)
    if (!wanted()) return
    if (!context || !listenContextPlays()) {
      sample.value = 'blocked'
      return
    }
    sample.value = 'played'
    await ringOnce(context)
  } finally {
    releaseListenContext(holder)
  }
}

/** iPhone app: a lost sound would neither notify nor ring. Unknown, as in older builds, is no reason to warn. */
const alertsNobody = (notifications: NativeMonitorAudioStatus['notifications']): boolean =>
  quiet.value === 'off' && (notifications === 'unanswered' || notifications === 'off')

/** Whether this device rings for a lost sound: one answer for every room, and the page around them. */
export const useLostSoundRing = () => {
  read()
  newsTold.value ||= wasToldRingNews() || stored === 'on' || stored === 'off'
  return {
    ring: readonly(ring),
    quiet,
    alertsNobody,
    kept: readonly(kept),
    sample: readonly(sample),
    /** It used to ring by itself here, and nobody has seen yet that it doesn't. */
    news: computed(() => !newsTold.value && !nursery.value && !ring.value),
    dismissNews: (): void => {
      newsTold.value = true
      noteRingNewsTold()
    },
    /** Call it straight from the tap: turning it on plays a sample. */
    setRing: (on: boolean): void => {
      if (nursery.value) return
      ring.value = on
      sample.value = null
      kept.value = storeRingChoice(on)
      if (kept.value) stored = on ? 'on' : 'off'
      newsTold.value = true
      noteRingNewsTold()
      const current = ++choice
      setTimeout(() => { if (current === choice) sample.value = null }, SAMPLE_TOLD_MS)
      const told = tellApp()
      if (!on) return
      if (usesNativeMonitorAudio()) void told.then(() => playSample(current)).catch(() => undefined)
      else void playSample(current).catch(() => undefined)
    },
    tellApp,
    /** Another tab may have made this device a nursery, or changed the choice, since. */
    recheck
  }
}

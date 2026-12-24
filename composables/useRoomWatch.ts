import { onBeforeUnmount, readonly, ref } from 'vue'
import type { MonitorConnectionState } from '../types/monitor'
import { createSoundEvidence, WARN_AFTER_MS, type Microphone, type SoundReceived } from '../utils/soundEvidence'

const LOOK_EVERY_MS = 1_000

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
  /** It was received at some point since this view opened. */
  const everReceived = ref(false)
  let lastReceived = Date.now()
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const look = async (): Promise<void> => {
    // Reading the numbers may fail or hang with the connection; the clock must not wait for it.
    const sample = await Promise.race([
      room.soundReceived().catch(() => null),
      new Promise<null>(resolve => setTimeout(() => resolve(null), LOOK_EVERY_MS))
    ])
    if (stopped) return
    const now = Date.now()
    evidence.record(room.state.value === 'connected' ? sample : null, now)
    microphone.value = evidence.microphone(now)
    arriving.value = evidence.isArriving(now) && microphone.value !== 'dead'
    if (arriving.value) {
      lastReceived = now
      everReceived.value = true
    }
    if (now - lastReceived < WARN_AFTER_MS) lostSince.value = null
    else if (lostSince.value?.getTime() !== lastReceived) lostSince.value = new Date(lastReceived)
    timer = setTimeout(look, LOOK_EVERY_MS)
  }
  void look()

  onBeforeUnmount(() => {
    stopped = true
    if (timer) clearTimeout(timer)
  })

  return {
    arriving: readonly(arriving),
    microphone: readonly(microphone),
    lostSince: readonly(lostSince),
    everReceived: readonly(everReceived)
  }
}

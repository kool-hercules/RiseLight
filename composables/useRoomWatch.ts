import { onBeforeUnmount, readonly, ref } from 'vue'
import type { MonitorConnectionState } from '../types/monitor'
import type { SoundReceived } from '../utils/roomSource'
import { createSoundEvidence, WARN_AFTER_MS } from '../utils/soundEvidence'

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
  /** Sound from a live microphone is reaching this phone now. */
  const arriving = ref(false)
  const microphoneDead = ref(false)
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
    microphoneDead.value = evidence.isMicrophoneDead(now)
    arriving.value = evidence.isArriving(now) && !microphoneDead.value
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
    microphoneDead: readonly(microphoneDead),
    lostSince: readonly(lostSince),
    everReceived: readonly(everReceived)
  }
}

import { onBeforeUnmount, watch } from 'vue'
import type { DeviceCredential } from '../types/monitor'
import { getMediaToken } from '../utils/monitorApi'

/** The first wait after a call. Each one after it is twice as long. */
export const FIRST_CALL_WAIT_MS = 20_000
/** As often as our server's own job (expire-sitters.ts) calls for whoever is waiting. */
export const LONGEST_CALL_WAIT_MS = 5 * 60_000

/**
 * Calls a nursery's iPad to LiveKit again and again while a parent looks at its
 * empty room. Asking for a token is what calls it; the token isn't needed. The
 * call that came with this phone's own token may be lost, and a phone LiveKit
 * let back in without a new token has not called at all.
 */
export const useCallAgain = (options: {
  /** The room being waited for, or null when there is none. The waits start over with another one only. */
  room: () => string | null
  /** It is out of LiveKit, as far as is known. Never so where iPads don't leave it. */
  away: () => boolean
  credential: () => Readonly<DeviceCredential> | null
}): void => {
  let timer: ReturnType<typeof setTimeout> | null = null
  let wait = FIRST_CALL_WAIT_MS
  let lastRoom: string | null = null
  let last: { steady: number; wall: number; wait: number } | null = null

  /**
   * How long until the next call may go out. The steady clock never goes back,
   * but may stand still while the phone sleeps. The wall clock goes on then, but
   * can be set. Going by whichever saw more time pass costs one early call at most.
   */
  const left = (): number => last ? Math.ceil(last.wait - Math.max(performance.now() - last.steady, Date.now() - last.wall)) : 0
  const stop = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  const plan = (): void => {
    stop()
    if (!options.room() || !options.away() || document.visibilityState !== 'visible') return
    const pause = left()
    if (pause > 0) timer = setTimeout(plan, pause)
    else call()
  }
  const call = (): void => {
    const [room, credential] = [options.room(), options.credential()]
    if (!room || !credential) return
    // Before anything that may come back here.
    last = { steady: performance.now(), wall: Date.now(), wait }
    wait = Math.min(LONGEST_CALL_WAIT_MS, wait * 2)
    void getMediaToken(credential, 'video', room).catch(() => undefined)
    plan()
  }

  // It is null whenever this phone reconnects or a picture comes: the same room goes on where it was.
  watch(options.room, room => {
    if (!room || room === lastRoom) return
    lastRoom = room
    wait = FIRST_CALL_WAIT_MS
    last = null
  }, { flush: 'sync', immediate: true })
  watch([options.room, options.away], plan, { immediate: true })
  document.addEventListener('visibilitychange', plan)
  onBeforeUnmount(() => {
    stop()
    document.removeEventListener('visibilitychange', plan)
  })
}

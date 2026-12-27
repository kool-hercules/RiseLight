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
  /** The room being waited for, or null when there is none. The waits start over with another one. */
  room: () => string | null
  /** It is out of LiveKit, as far as is known. Never so where iPads don't leave it. */
  away: () => boolean
  credential: () => Readonly<DeviceCredential> | null
}): void => {
  let timer: ReturnType<typeof setTimeout> | null = null
  let wait = FIRST_CALL_WAIT_MS
  let notBefore = 0

  const stop = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  const plan = (): void => {
    stop()
    if (!options.room() || !options.away() || document.visibilityState !== 'visible') return
    if (Date.now() < notBefore) timer = setTimeout(plan, notBefore - Date.now())
    else call()
  }
  const call = (): void => {
    const [room, credential] = [options.room(), options.credential()]
    if (!room || !credential) return
    // Before anything that may come back here.
    notBefore = Date.now() + wait
    wait = Math.min(LONGEST_CALL_WAIT_MS, wait * 2)
    void getMediaToken(credential, 'video', room).catch(() => undefined)
    plan()
  }

  watch(options.room, () => {
    wait = FIRST_CALL_WAIT_MS
    notBefore = 0
  }, { flush: 'sync' })
  watch([options.room, options.away], plan, { immediate: true })
  document.addEventListener('visibilitychange', plan)
  onBeforeUnmount(() => {
    stop()
    document.removeEventListener('visibilitychange', plan)
  })
}

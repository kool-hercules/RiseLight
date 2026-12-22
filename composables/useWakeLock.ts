import { onBeforeUnmount, readonly, ref, watch, type Ref } from 'vue'

// A night light is useless if the screen sleeps, so hold a screen wake lock
// while the light is on. Browsers release the lock whenever the tab is hidden
// (or the device auto-locks), so we re-acquire on visibility change. Everything
// degrades to a no-op where the API is unavailable (older Safari, non-secure
// contexts) rather than throwing. `supported`/`held` let the page warn when the
// light is armed but the screen may still sleep.
export const useWakeLock = (active: Readonly<Ref<boolean>>) => {
  const isSupported = typeof navigator !== 'undefined' && 'wakeLock' in navigator && Boolean(navigator.wakeLock)
  const supported = ref(isSupported)
  const held = ref(false)
  let sentinel: WakeLockSentinel | null = null
  // At most one request in flight. A second acquire() while one is pending
  // would otherwise request (and then leak) a second sentinel.
  let pending: Promise<void> | null = null
  // Bumped by every release(). A request that resolves after a release (the
  // light went off, or the component unmounted, while the browser was still
  // granting it) sees a stale generation and lets go of the lock at once,
  // instead of holding the screen on with nothing left to release it.
  let generation = 0
  let disposed = false

  const releaseSentinel = async (current: WakeLockSentinel): Promise<void> => {
    try {
      await current.release()
    } catch {
      // Already released (e.g. the tab was hidden), so nothing to do.
    }
  }

  const release = async (): Promise<void> => {
    generation += 1
    const current = sentinel
    sentinel = null
    held.value = false
    if (current) {
      await releaseSentinel(current)
    }
  }

  const request = async (requestGeneration: number): Promise<void> => {
    let acquired: WakeLockSentinel
    try {
      acquired = await navigator.wakeLock.request('screen')
    } catch {
      sentinel = null
      held.value = false
      return
    }

    if (requestGeneration !== generation || disposed || !active.value) {
      await releaseSentinel(acquired)
      return
    }

    sentinel = acquired
    held.value = true
    // If the OS drops the lock (tab hidden, battery saver), forget the stale
    // handle so the next visibility/active change can request a fresh one.
    acquired.addEventListener('release', () => {
      if (sentinel === acquired) {
        sentinel = null
        held.value = false
      }
    })
  }

  const acquire = async (): Promise<void> => {
    // Let an in-flight request settle first: it may have been superseded by a
    // release, in which case this call has to ask again.
    if (pending) {
      await pending
    }
    if (!isSupported || disposed || !active.value || sentinel || document.visibilityState !== 'visible') {
      return
    }
    if (pending) {
      // Another caller started a fresh request while we waited.
      return pending
    }

    const attempt = request(generation).finally(() => {
      if (pending === attempt) {
        pending = null
      }
    })
    pending = attempt
    return attempt
  }

  const handleVisibility = (): void => {
    if (document.visibilityState === 'visible' && active.value) {
      void acquire()
    }
  }

  watch(
    active,
    isActive => {
      if (isActive) {
        void acquire()
      } else {
        void release()
      }
    },
    { immediate: true }
  )

  if (isSupported) {
    document.addEventListener('visibilitychange', handleVisibility)
  }

  onBeforeUnmount(() => {
    disposed = true
    if (isSupported) {
      document.removeEventListener('visibilitychange', handleVisibility)
    }
    void release()
  })

  return { supported: readonly(supported), held: readonly(held), acquire, release }
}

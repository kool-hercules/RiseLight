import { Capacitor } from '@capacitor/core'

// Whether this device is a nursery: a sound there wakes the baby. Asked anew
// each time, because another tab may have made it one after this page opened.

const LOCK = 'riselight-nursery'
/** An alarm doesn't wait longer than this for the answer. */
const ANSWER_MS = 1_000

/** Tells this browser's other tabs that a nursery is open in this one, until called back or the tab is gone. */
export const holdNursery = (): (() => void) => {
  let release = (): void => undefined
  const held = new Promise<void>(resolve => { release = resolve })
  try {
    void navigator.locks?.request(LOCK, { mode: 'shared' }, () => held).catch(() => undefined)
  } catch {
    // Without locks, what this device is stored as still tells.
  }
  return release
}

const openInSomeTab = async (): Promise<boolean> =>
  (await navigator.locks?.query())?.held?.some(lock => lock.name === LOCK) ?? false

/** Whether another tab has the nursery open: it would go on sending. Null if this browser can't tell. */
export const isNurseryInOtherTab = async (): Promise<boolean | null> => {
  // The app has no tabs.
  if (Capacitor.isNativePlatform()) return false
  try {
    if (!navigator.locks) return null
    // A lock of this page's own shows which of the holders is this page.
    const own = `${LOCK}-${Date.now()}-${Math.random()}`
    return await navigator.locks.request(own, async () => {
      const held = (await navigator.locks.query()).held ?? []
      const me = held.find(lock => lock.name === own)?.clientId
      return held.some(lock => lock.name === LOCK && lock.clientId !== me)
    })
  } catch {
    return null
  }
}

/**
 * `isStoredAsNursery`: what this device is set up as, read from storage now.
 * Null when there was no answer: what was known before still holds then.
 */
export const isNurseryHere = async (isStoredAsNursery: () => Promise<boolean>): Promise<boolean | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const answers = Promise.all([isStoredAsNursery().catch(() => null), openInSomeTab().catch(() => false)])
    .then(([stored, open]) => open || stored)
  try {
    return await Promise.race([answers, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ANSWER_MS) })])
  } finally {
    clearTimeout(timer)
  }
}

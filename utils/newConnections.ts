import { ref } from 'vue'
import type { NewAddition, NewConnection } from '../types/monitor'
import { getBrowserStorage, safeGetItem, safeSetItem } from './safeStorage'

// "An account was connected" is said on every device of that person until it is
// answered on one of them. The server remembers that for the person, and this
// browser for itself: at once, and when it was answered where it was done. On the phone it was done on it waits until that is opened
// again: the one who did it knows, but the phone may belong to somebody else.
// The same goes for phones and nursery devices that joined. Their IDs are from
// the same row of numbers.

const SEEN_KEY = 'riselight-connections-seen-v1'
const KEEP = 200

const readSeen = (): number[] => {
  try {
    const value = JSON.parse(safeGetItem(getBrowserStorage(), SEEN_KEY) ?? '[]') as unknown
    return Array.isArray(value) ? value.filter(Number.isSafeInteger) : []
  } catch {
    return []
  }
}
export const noteSeen = (...ids: number[]): void => {
  safeSetItem(getBrowserStorage(), SEEN_KEY, JSON.stringify([...new Set([...readSeen(), ...ids])].slice(-KEEP)))
}

/** Until this page is hidden or loaded anew: an app on the Home Screen can stay loaded for weeks. */
const justConnectedHere = ref(false)
const onceHidden = (then: () => void): void => {
  const hidden = (): void => {
    if (document.visibilityState === 'visible') return
    then()
    document.removeEventListener('visibilitychange', hidden)
  }
  document.addEventListener('visibilitychange', hidden)
}
export const noteConnectedHere = (): void => {
  justConnectedHere.value = true
  onceHidden(() => { justConnectedHere.value = false })
}

/** The next one to tell about here, or null. Right after connecting it is quiet, but not once somebody came in that way. */
export const nextConnection = (connections: readonly NewConnection[] | undefined): NewConnection | null => {
  const seen = readSeen()
  return connections?.find(({ id, here, letIn, nurseries }) =>
    !seen.includes(id) && !(here && justConnectedHere.value && !letIn.length && !nurseries.length)) ?? null
}

/** Let in on this phone since the page was opened. */
const justAddedHere = ref<number[]>([])
let known: Set<number> | null = null
/** To be told of every list, in order: what turns up in a later one was added meanwhile. */
export const heardAdditions = (additions: readonly NewAddition[]): void => {
  const fresh = known ? additions.filter(({ id, here }) => here && !known!.has(id)).map(({ id }) => id) : []
  known = new Set([...(known ?? []), ...additions.map(({ id }) => id)])
  if (!fresh.length || document.visibilityState !== 'visible') return
  if (!justAddedHere.value.length) onceHidden(() => { justAddedHere.value = [] })
  justAddedHere.value = [...justAddedHere.value, ...fresh]
}
export const forgetAdditionsForTests = (): void => {
  known = null
  justAddedHere.value = []
}

/** An account's notice was answered: with it, whoever it named. Who comes in later is told. */
export const noteConnectionSeen = (id: number, additions: readonly NewAddition[] = []): void =>
  noteSeen(id, ...additions.filter(({ listedIn }) => listedIn?.includes(id)).map(addition => addition.id))

/** The next phone or nursery device to tell about here, or null. Not while an account's notice that names it is unanswered here. */
export const nextAddition = (additions: readonly NewAddition[] | undefined): NewAddition | null => {
  const seen = readSeen()
  return additions?.find(({ id, listedIn }) =>
    !seen.includes(id) && !justAddedHere.value.includes(id) && !listedIn?.some(connection => !seen.includes(connection))) ?? null
}

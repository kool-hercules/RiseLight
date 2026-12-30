import { getBrowserStorage, safeGetItem, safeSetItem } from './safeStorage'

// A list of when a room's sound was missing, so nobody has to watch through a
// night to know. It stays on this phone, and survives a page that was closed.

const KEY = 'riselight.monitor.soundLosses'
const KEPT_FOR_MS = 24 * 60 * 60_000
const KEPT = 200

export interface SoundLoss {
  room: string
  /**
   * 'opened': the page was opened then, so it can't tell of the time before.
   * 'unheard': from then on nothing had been heard yet, however often it tried.
   * 'unchecked': the phone had stopped the page, so sound may have played or not.
   */
  kind: 'opened' | 'unheard' | 'unchecked' | 'lost'
  from: number
  /** Null while it lasts, and for good if the page closed before the sound was back. */
  until: number | null
}

const all = (now: number): SoundLoss[] => {
  try {
    const kept: unknown = JSON.parse(safeGetItem(getBrowserStorage(), KEY) ?? '[]')
    return Array.isArray(kept) ? (kept as SoundLoss[]).filter(entry => now - (entry?.until ?? entry?.from) < KEPT_FOR_MS) : []
  } catch {
    return []
  }
}

export const soundLosses = (room: string, now = Date.now()): SoundLoss[] => all(now).filter(entry => entry.room === room)

/** The newest that fit. An opened page never pushes out a loss: its own lines go first, the oldest before the others. */
const fitting = (entries: SoundLoss[]): SoundLoss[] => {
  let over = entries.length - KEPT
  return entries.filter(({ kind }) => kind !== 'opened' || over-- <= 0).slice(-KEPT)
}

/** Adds an entry, or replaces the one that began at the same moment. */
export const noteSoundLoss = (entry: SoundLoss, now = Date.now()): SoundLoss[] => {
  const others = all(now).filter(kept => kept.room !== entry.room || kept.kind !== entry.kind || kept.from !== entry.from)
  safeSetItem(getBrowserStorage(), KEY, JSON.stringify(fitting([...others, entry])))
  return soundLosses(entry.room, now)
}

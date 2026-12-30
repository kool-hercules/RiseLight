import { computed, ref } from 'vue'
import { noteSoundLoss, soundLosses, type SoundLoss } from '../utils/soundLosses'

const changes = ref(0)

/** Keeps when a room's sound was missing, for the list behind the line at the foot of the watching page. */
export const recordSoundLoss = (entry: SoundLoss): void => {
  noteSoundLoss(entry)
  changes.value++
}

/** Opening a room takes a few seconds. Longer without its sound belongs in the list. */
export const UNHEARD_AFTER_MS = 10_000

/** Notes that this page watches a room from now on. Call the result once it is heard, or no longer watched: until then nothing was. */
export const recordOpened = (room: string, from = Date.now()): (() => void) => {
  recordSoundLoss({ room, kind: 'opened', from, until: from })
  let waiting = true
  const timer = setTimeout(() => recordSoundLoss({ room, kind: 'unheard', from, until: null }), from + UNHEARD_AFTER_MS - Date.now())
  return () => {
    if (!waiting) return
    waiting = false
    clearTimeout(timer)
    const until = Date.now()
    if (until - from >= UNHEARD_AFTER_MS) recordSoundLoss({ room, kind: 'unheard', from, until })
  }
}

/** The last day of each of these rooms, newest first. */
export const useSoundLosses = (rooms: () => readonly { id: string; name: string }[]) => computed(() => {
  void changes.value
  return rooms().map(room => ({ ...room, losses: soundLosses(room.id).reverse() }))
})

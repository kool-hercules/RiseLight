import { computed, ref } from 'vue'
import { noteSoundLoss, soundLosses, type SoundLoss } from '../utils/soundLosses'

const changes = ref(0)

/** Keeps when a room's sound was missing, for the list behind the line at the foot of the watching page. */
export const recordSoundLoss = (entry: SoundLoss): void => {
  noteSoundLoss(entry)
  changes.value++
}

/** The last day of each of these rooms, newest first. */
export const useSoundLosses = (rooms: () => readonly { id: string; name: string }[]) => computed(() => {
  void changes.value
  return rooms().map(room => ({ ...room, losses: soundLosses(room.id).reverse() }))
})

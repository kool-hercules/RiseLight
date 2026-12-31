import { onBeforeUnmount, type Ref } from 'vue'
import { CHIME_MS, createChimePlayer } from '../utils/chime'
import { noteLightSound } from '../utils/lightSound'

// Thin Vue wrapper around the chime engine. Priming is always allowed (it must
// run inside a user gesture regardless of the current toggle, so enabling the
// chime mid-session still works), but the chime only sounds when enabled.
// Both resolve false when audio is blocked pending a tap.
export const useChime = (enabled: Readonly<Ref<boolean>>) => {
  const player = createChimePlayer()
  let over: ReturnType<typeof setTimeout> | null = null

  // Call inside a tap so the AudioContext unlocks under a real gesture.
  const prime = (): Promise<boolean> => player.prime()

  const play = async (): Promise<boolean> => {
    if (!enabled.value) {
      return true
    }
    if (over) clearTimeout(over)
    noteLightSound('chime', true)
    const played = await player.play().catch(() => false)
    if (over) clearTimeout(over)
    over = setTimeout(() => noteLightSound('chime', false), played ? CHIME_MS : 0)
    return played
  }

  onBeforeUnmount(() => {
    if (over) clearTimeout(over)
    noteLightSound('chime', false)
    void player.dispose()
  })

  return { prime, play, isPrimed: player.isPrimed }
}

import { computed, type Ref } from 'vue'
import type { Settings } from '../types'
import type { useAmbient } from './useAmbient'
import { AMBIENT_SOUNDS } from '../utils/ambient'
import { LOWEST_LEVEL, MOST_AT_ONCE, readSoundChange, type Refusal, type SoundNow } from '../utils/roomControl/messages'
import type { ControlledPart } from '../utils/roomControl/nursery'
import { HOLDS_AT_MOST_MS, isSound, nextPlannedSound } from '../utils/roomControl/phoneSound'
import type { Override } from '../utils/routine'

// The nursery's sound, changed from a phone. It holds until the plan next starts
// or stops the sound, and is never saved in Settings. The sleep timer still
// ends it. Whoever changes the sound at the iPad takes over at once.
export const useRemoteSound = (options: {
  ambient: Pick<ReturnType<typeof useAmbient>, 'activeSoundId' | 'isPlaying' | 'sleepTimerEndsAt' | 'volume' | 'playFromPhone' | 'stopFromPhone' | 'setVolumeFromPhone'>
  settings: Readonly<Ref<Settings>>
  currentTime: Readonly<Ref<Date>>
  override: Readonly<Ref<Override | null>>
  /** So that no tap at the iPad brings back what the phone ended (useRoutineAudio.ts). */
  decided: (needsTap: boolean) => void
}): ControlledPart<SoundNow> => {
  const { ambient, settings } = options
  const planned = computed(() => nextPlannedSound(options.currentTime.value, settings.value, options.override.value))
  const until = (): number => planned.value?.at ?? Date.now() + HOLDS_AT_MOST_MS

  const next = (): SoundNow['next'] => {
    const plan = planned.value
    if (ambient.isPlaying.value && ambient.sleepTimerEndsAt.value !== null && !(plan && plan.at < ambient.sleepTimerEndsAt.value)) return { at: ambient.sleepTimerEndsAt.value, what: 'stops' }
    if (plan?.what === 'starts') return settings.value.ambientAutoStart && settings.value.ambientSound ? plan : null
    if (ambient.isPlaying.value) return plan
    // Silent already: the start after that.
    const after = plan && nextPlannedSound(new Date(plan.at), settings.value, options.override.value)
    return after?.what === 'starts' && settings.value.ambientAutoStart && settings.value.ambientSound ? after : null
  }
  const now = (): SoundNow => ({
    playing: ambient.isPlaying.value ? ambient.activeSoundId.value : null,
    usual: settings.value.ambientSound,
    volume: Math.round(ambient.volume.value),
    sounds: AMBIENT_SOUNDS.map(({ id }) => id),
    next: next()
  })
  const change = async (set: unknown): Promise<Refusal | null> => {
    const wanted = readSoundChange(set)
    if (!wanted) return 'value'
    if (wanted.volume !== undefined) {
      const volume = Math.round(ambient.volume.value)
      if (wanted.volume < Math.min(LOWEST_LEVEL, volume) || Math.abs(wanted.volume - volume) > MOST_AT_ONCE) return 'value'
      ambient.setVolumeFromPhone(wanted.volume, until())
      return null
    }
    if (wanted.play === null) {
      ambient.stopFromPhone(until())
      options.decided(false)
      return null
    }
    if (!isSound(wanted.play)) return 'value'
    const plays = await ambient.playFromPhone(wanted.play, until())
    if (plays === null) return 'changed'
    options.decided(!plays)
    return plays ? null : 'tap'
  }
  return { now, change }
}

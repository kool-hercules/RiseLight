import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import type { AmbientSoundId, LightState, Settings } from '../types'
import { isSleepPhase } from '../utils/modes'
import { AUDIO_UNLOCK_EVENTS, createAudioUnlocker } from '../utils/audioUnlock'

// The players are injected (the page passes the real useChime/useAmbient) so
// tests can drive the routine's sound logic with fakes.
export interface RoutineChime {
  prime: () => Promise<boolean>
  play: () => Promise<boolean>
}

export interface RoutineAmbient {
  prime: () => Promise<boolean>
  selectSound: (id: AmbientSoundId) => Promise<boolean>
  stopPlayback: () => void
  isPlaying: Readonly<Ref<boolean>>
  // Set while the OS has silenced a sound that needs a tap to restart.
  interruptedSound?: Readonly<Ref<AmbientSoundId | null>>
  /** What a phone started, or null where it stopped the sound (useAmbient.ts). */
  fromPhone?: Readonly<Ref<{ readonly sound?: AmbientSoundId | null } | null>>
  /** As selectSound, for a sound that was to play already. */
  playAgain?: (id: AmbientSoundId) => Promise<boolean>
  endPhone?: () => void
}

// Everything the routine does with sound: auto-start at story time or
// lights-out, stop at morning or "off for now", the "okay to get up" chime, and
// the one-tap unlock for browsers that block audio until a gesture.
export const useRoutineAudio = (options: {
  currentState: Readonly<Ref<LightState>>
  settings: Readonly<Ref<Settings>>
  isArmed: Readonly<Ref<boolean>>
  chime: RoutineChime
  ambient: RoutineAmbient
  /** False while the light is off by a phone's word alone: a light that is off says nothing in the morning either. */
  mayChime?: () => boolean
}) => {
  const { currentState, settings, isArmed, chime, ambient } = options

  // Browsers only let audio start under a user gesture. The routine now runs by
  // itself (no nightly tap), so when a scheduled sound or chime is blocked we
  // raise one flag; the kid screen shows a tiny dim speaker badge and the next
  // tap anywhere unlocks both players and retries the pending sound.
  const needsAudioUnlock = ref(false)
  let pendingSound: AmbientSoundId | null = null

  const startAmbient = async (id: AmbientSoundId, again = false): Promise<void> => {
    if (!(await (again && ambient.playAgain ? ambient.playAgain(id) : ambient.selectSound(id)))) {
      pendingSound = id
      needsAudioUnlock.value = true
    }
  }

  const autoStartAmbient = (): void => {
    const saved = settings.value.ambientSound
    if (settings.value.ambientAutoStart && saved) {
      void startAmbient(saved)
    }
  }

  const primeChime = (): void => {
    void chime.prime().then(ok => {
      if (!ok) {
        needsAudioUnlock.value = true
      }
    })
  }

  // Must run synchronously inside the gesture: both prime() calls start before
  // any await.
  const primeAudio = async (): Promise<boolean> => {
    const [chimeOk, ambientOk] = await Promise.all([chime.prime(), ambient.prime()])
    return chimeOk && ambientOk
  }

  const unlocker = createAudioUnlocker(primeAudio)

  const unlockAudio = async (): Promise<void> => {
    if (!needsAudioUnlock.value) {
      return
    }
    await unlocker(async unlocked => {
      const retry = pendingSound
      pendingSound = null
      if (retry && isSleepPhase(currentState.value)) {
        await startAmbient(retry, true)
      }
      needsAudioUnlock.value = !unlocked || pendingSound !== null
    })
  }

  // Story time (or lights-out with no wind-down, a manual start, or a nap)
  // starts the saved sound; morning and "off for now" stop it.
  watch(currentState, (state, previous) => {
    if (
      (state === 'bedtime' && previous !== 'bedtime')
      || (state === 'night' && !isSleepPhase(previous))
    ) {
      autoStartAmbient()
    }

    if (state === 'awake' || (state === 'inactive' && previous !== 'awake')) {
      pendingSound = null
      ambient.endPhone?.()
      // Also a sound an interruption silenced: left alone, a later resume of
      // the audio context would bring it back in the morning.
      if (ambient.isPlaying.value || (ambient.interruptedSound?.value ?? null) !== null) {
        ambient.stopPlayback()
      }
    }

    // Sound the chime only when the routine crosses into "okay to get up" from
    // an earlier lit phase. Reloads into an already-green morning don't chime.
    if (state === 'awake' && (previous === 'night' || previous === 'wake') && options.mayChime?.() !== false) {
      void chime.play().then(played => {
        if (!played) {
          needsAudioUnlock.value = true
        }
      })
    }
  })

  // An OS interruption (iOS call, Siri) silenced the bedtime sound and the
  // browser will not resume it without a gesture: treat it like a blocked
  // auto-start, so the badge shows and the next tap restarts it. Once the
  // interruption is over for any reason (audio came back by itself, the sleep
  // timer ended the sound, morning or a stop), drop the retry, and the badge
  // too if this raised it. Synchronous, so it settles before anything that
  // runs right after (the morning chime may raise the badge for itself).
  let badgeRaisedByInterruption = false
  if (ambient.interruptedSound) {
    watch(ambient.interruptedSound, (id, previous) => {
      if (id !== null) {
        if (!isSleepPhase(currentState.value)) {
          return
        }
        pendingSound = id
        badgeRaisedByInterruption = !needsAudioUnlock.value
        needsAudioUnlock.value = true
        return
      }
      if (previous !== null && pendingSound === previous) {
        pendingSound = null
      }
      if (badgeRaisedByInterruption && pendingSound === null) {
        needsAudioUnlock.value = false
      }
      badgeRaisedByInterruption = false
    }, { flush: 'sync' })
  }

  // Turning the chime on is a tap, so try to unlock right away.
  watch(() => settings.value.chimeEnabled, enabled => {
    if (enabled) {
      primeChime()
    }
  })

  const handleUnlockGesture = (): void => {
    void unlockAudio()
  }

  onMounted(() => {
    for (const type of AUDIO_UNLOCK_EVENTS) {
      document.addEventListener(type, handleUnlockGesture, true)
    }

    // A reload mid-routine: try to resume the bedtime sound and pre-unlock the
    // chime. Without a gesture these usually come back blocked, which raises the
    // unlock badge so one tap restores both.
    const kept = ambient.fromPhone?.value
    if (kept?.sound) {
      void startAmbient(kept.sound, true)
    } else if (isSleepPhase(currentState.value) && kept?.sound !== null) {
      if (kept && settings.value.ambientSound) {
        if (settings.value.ambientAutoStart) void startAmbient(settings.value.ambientSound, true)
      } else {
        autoStartAmbient()
      }
    }
    if (settings.value.chimeEnabled && isArmed.value) {
      primeChime()
    }
  })

  onBeforeUnmount(() => {
    for (const type of AUDIO_UNLOCK_EVENTS) {
      document.removeEventListener(type, handleUnlockGesture, true)
    }
  })

  /** A phone decided about the sound: no tap brings back what waited for one. `needsTap`: the next one unlocks it. */
  const phoneDecided = (needsTap: boolean): void => {
    if (needsTap) needsAudioUnlock.value = true
    else pendingSound = null
  }

  return { needsAudioUnlock, startAmbient, primeAudio, phoneDecided }
}

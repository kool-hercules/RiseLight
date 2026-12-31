import { readonly, ref, watch } from 'vue'
import type { AmbientSoundId } from '../types'
import { createAmbientPlayer, isResumableState } from '../utils/ambient'
import { noteLightSound } from '../utils/lightSound'
import { useSettings } from './useSettings'

// Stateful, module-singleton wrapper around the ambient engine — mirrors the
// useSettings convention so a home-screen quick control and the settings picker
// share one player and one view of what's playing. It owns the sleep timer and
// keeps the engine's volume in sync with the persisted setting.
//
// Persistence split: `settings.ambientSound` is the last-selected sound (the
// picker highlight, survives reload); `activeSoundId`/`isPlaying` are the live
// runtime state. Story time can auto-start the saved sound (wired in
// pages/index.vue); when the browser blocks that without a gesture, play()
// resolves false and the page asks for one tap.

const SLEEP_FADE_SECONDS = 25

const player = createAmbientPlayer()

const activeSoundId = ref<AmbientSoundId | null>(null)
const isPlaying = ref(false)
const sleepTimerEndsAt = ref<number | null>(null)
// The sound that went silent because the OS interrupted audio (iOS: a phone
// call, Siri, an alarm) and could not be resumed without a tap. While set,
// isPlaying is false so the UI never claims a silent sound is playing; the
// routine raises its one-tap unlock badge to restart it. Cleared when audio
// comes back by itself or any play/stop supersedes it.
const interruptedSound = ref<AmbientSoundId | null>(null)

let sleepHandle: ReturnType<typeof setTimeout> | null = null
let hasInitialized = false
let recovering: Promise<void> | null = null

const clearSleepTimer = (): void => {
  if (sleepHandle) {
    clearTimeout(sleepHandle)
    sleepHandle = null
  }
  sleepTimerEndsAt.value = null
}

const fireSleepTimer = (): void => {
  sleepHandle = null
  sleepTimerEndsAt.value = null
  void player.fadeOutAndStop(SLEEP_FADE_SECONDS)
  fadesFor(SLEEP_FADE_SECONDS)
  activeSoundId.value = null
  isPlaying.value = false
  interruptedSound.value = null
  // Keep the persisted selection so the picker still shows the user's choice.
}

let fading: ReturnType<typeof setTimeout> | null = null
/** Once the fade of a sound that was stopped is over, unless another begins before. */
const fadesFor = (seconds: number): void => {
  if (fading) clearTimeout(fading)
  fading = setTimeout(() => noteLightSound('ambient', false), seconds * 1_000 + 500)
}

const armSleepTimer = (minutes: number): void => {
  clearSleepTimer()
  if (minutes <= 0 || !isPlaying.value || typeof window === 'undefined') {
    return
  }
  const ms = minutes * 60_000
  sleepTimerEndsAt.value = Date.now() + ms
  sleepHandle = setTimeout(fireSleepTimer, ms)
}

// The sleep timer of an interrupted sound whose restart was blocked (no
// gesture yet), kept for the retry so the time played before still counts.
let blockedResume: { id: AmbientSoundId; endsAt: number } | null = null

// Restarting the interrupted sound keeps the sleep timer it already had, so
// the time played before the interruption counts.
const resumeSleepTimer = (endsAt: number): void => {
  clearSleepTimer()
  if (!isPlaying.value) {
    return
  }
  const remaining = endsAt - Date.now()
  if (remaining <= 0) {
    fireSleepTimer()
    return
  }
  sleepTimerEndsAt.value = endsAt
  sleepHandle = setTimeout(fireSleepTimer, remaining)
}

// Audio is running again: if it was the interrupted sound, it is audible again.
const markResumed = (): void => {
  const id = interruptedSound.value
  if (id !== null && player.currentId() === id) {
    activeSoundId.value = id
    isPlaying.value = true
  }
  interruptedSound.value = null
}

// Try to bring interrupted audio back without a gesture. If the browser still
// refuses, mark the sound interrupted instead of pretending it plays.
const recoverAudio = (): Promise<void> => {
  if (!isPlaying.value && interruptedSound.value === null) {
    return Promise.resolve()
  }
  if (recovering) {
    return recovering
  }
  recovering = player.resume().then(running => {
    if (running) {
      markResumed()
    } else if (isPlaying.value && activeSoundId.value !== null) {
      interruptedSound.value = activeSoundId.value
      activeSoundId.value = null
      isPlaying.value = false
    }
  }).finally(() => {
    recovering = null
  })
  return recovering
}

export const useAmbient = () => {
  const settings = useSettings()

  if (!hasInitialized && typeof window !== 'undefined') {
    hasInitialized = true

    // Keep the engine's master volume synced to the persisted setting.
    watch(
      () => settings.settings.value.ambientVolume,
      volume => player.setVolume(volume / 100),
      { immediate: true }
    )

    // A reset/import that clears the selection should also stop playback.
    watch(
      () => settings.settings.value.ambientSound,
      sound => {
        if (sound === null && (isPlaying.value || interruptedSound.value !== null)) {
          void player.stop()
          fadesFor(0)
          activeSoundId.value = null
          isPlaying.value = false
          interruptedSound.value = null
          clearSleepTimer()
        }
      }
    )

    // iOS interrupts audio for calls, Siri and alarms. Resume it when the
    // context reports the interruption, and settle the UI state either way.
    player.onStateChange(state => {
      if (state === 'running') {
        markResumed()
      } else if (isResumableState(state)) {
        void recoverAudio()
      }
    })

    // A backgrounded tab throttles setTimeout, so reconcile the sleep timer
    // against the wall clock when the app comes back to the foreground. Audio
    // may also have been interrupted while hidden.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') {
        return
      }
      void recoverAudio()
      if (sleepTimerEndsAt.value === null) {
        return
      }
      const remaining = sleepTimerEndsAt.value - Date.now()
      if (remaining <= 0) {
        fireSleepTimer()
      } else if (sleepHandle) {
        clearTimeout(sleepHandle)
        sleepHandle = setTimeout(fireSleepTimer, remaining)
      }
    })
  }

  // Call inside a user gesture so a later programmatic operation stays
  // unlocked. Applies the current volume. False = still blocked.
  const prime = (): Promise<boolean> => {
    const unlocked = player.prime()
    player.setVolume(settings.settings.value.ambientVolume / 100)
    return unlocked
  }

  // Resolves false when audio is blocked pending a user gesture.
  const selectSound = async (id: AmbientSoundId): Promise<boolean> => {
    const resumeEndsAt = (interruptedSound.value === id ? sleepTimerEndsAt.value : null)
      ?? (blockedResume?.id === id ? blockedResume.endsAt : null)
    blockedResume = null
    settings.updateAmbientSound(id)
    interruptedSound.value = null
    if (fading) clearTimeout(fading)
    noteLightSound('ambient', true)
    const unlocked = await player.play(id)
    activeSoundId.value = id
    isPlaying.value = player.isPlaying()
    if (!isPlaying.value) fadesFor(0)
    if (resumeEndsAt !== null) {
      // Blocked until a gesture: the retry must find the same deadline.
      if (!unlocked || !isPlaying.value) blockedResume = { id, endsAt: resumeEndsAt }
      resumeSleepTimer(resumeEndsAt)
    } else {
      armSleepTimer(settings.settings.value.sleepTimerMinutes)
    }
    return unlocked
  }

  // Stop playback but keep the saved selection (used when the light is turned
  // off — the device goes quiet, but the user's sound choice is remembered).
  const stopPlayback = (): void => {
    blockedResume = null
    void player.stop()
    fadesFor(0)
    activeSoundId.value = null
    isPlaying.value = false
    interruptedSound.value = null
    clearSleepTimer()
  }

  // Explicitly turn sound off in the picker: stop and forget the selection.
  const stopSound = (): void => {
    stopPlayback()
    settings.updateAmbientSound(null)
  }

  const setVolume = (value: number): void => {
    settings.updateAmbientVolume(value)
    player.setVolume(value / 100)
  }

  const setSleepTimer = (minutes: number): void => {
    settings.updateSleepTimerMinutes(minutes)
    armSleepTimer(minutes)
  }

  return {
    activeSoundId: readonly(activeSoundId),
    isPlaying: readonly(isPlaying),
    sleepTimerEndsAt: readonly(sleepTimerEndsAt),
    interruptedSound: readonly(interruptedSound),
    recoverAudio,
    prime,
    selectSound,
    stopSound,
    stopPlayback,
    setVolume,
    setSleepTimer,
    // For the sound icons (useSoundLevels): read the live audio.
    readAudio: player.readAudio,
    sampleRate: player.sampleRate
  }
}

import { computed, readonly, ref, shallowRef, watch } from 'vue'
import type { AmbientSoundId } from '../types'
import { createAmbientPlayer, isResumableState } from '../utils/ambient'
import { noteLightSound } from '../utils/lightSound'
import { keepLevel, keepPhoneSound, readLevel, readPhoneSound, type PhoneSound } from '../utils/roomControl/phoneSound'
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
/** What a phone starts comes in this slowly; what it stops goes out so. */
const PHONE_FADE_SECONDS = 4
/** Points of volume a second, of 100. */
const GLIDE_PER_SECOND = 5
const GLIDE_STEP_MS = 100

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

// What a parent changed from a phone: until the plan next starts or stops the
// sound, or somebody changes it here. Never saved as the choice of this iPad.
const phone = shallowRef<PhoneSound | null>(null)
const setPhone = (next: PhoneSound | null): void => {
  phone.value = next
  keepPhoneSound(next)
}

// The volume the player has now, which may be on its way.
let level = 50
let gliding: ReturnType<typeof setInterval> | null = null
const isGliding = ref(false)
/** Without telling the player. */
const arriveAt = (to: number): void => {
  if (gliding) {
    clearInterval(gliding)
    keepLevel(null)
  }
  gliding = null
  isGliding.value = false
  level = to
}
const setLevel = (to: number): void => {
  arriveAt(to)
  player.setVolume(to / 100)
}
const glide = (to: number): void => {
  if (gliding) clearInterval(gliding)
  // A page that is loaded again on the way starts from the lower of the two.
  keepLevel(level)
  const step = GLIDE_PER_SECOND * GLIDE_STEP_MS / 1_000
  isGliding.value = true
  gliding = setInterval(() => {
    if (Math.abs(to - level) <= step) arriveAt(to)
    else level += Math.sign(to - level) * step
    player.setVolume(level / 100, true)
  }, GLIDE_STEP_MS)
}

/** What nobody hears is there at once. */
const glideTo = (to: number): void => {
  if (isPlaying.value || fading) glide(to)
  else setLevel(to)
}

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
  if (phone.value?.sound) setPhone({ ...phone.value, sound: null })
  // Keep the persisted selection so the picker still shows the user's choice.
}

let fading: ReturnType<typeof setTimeout> | null = null
/** Once the fade of a sound that was stopped is over, unless another begins before. */
const fadesFor = (seconds: number): void => {
  if (fading) clearTimeout(fading)
  fading = setTimeout(() => {
    fading = null
    noteLightSound('ambient', false)
  }, seconds * 1_000 + 500)
}
const endFading = (): void => {
  if (fading) clearTimeout(fading)
  fading = null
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

    phone.value = readPhoneSound()
    const from = readLevel()
    const to = phone.value?.volume ?? settings.settings.value.ambientVolume
    setLevel(Math.min(from ?? to, to))
    if (level < to) glide(to)
    else if (from !== null) keepLevel(null)
    // Keep the engine's master volume synced to the persisted setting. Changed
    // here, it counts at once.
    watch(
      () => settings.settings.value.ambientVolume,
      volume => {
        if (phone.value?.volume !== undefined) setPhone({ ...phone.value, volume: undefined })
        setLevel(volume)
      }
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
    player.setVolume(level / 100)
    return unlocked
  }

  /** What a phone changed is over: the choice and the volume of this iPad count again. */
  const endPhone = (): void => {
    if (!phone.value) return
    const { volume } = phone.value
    setPhone(null)
    if (volume !== undefined) glideTo(settings.settings.value.ambientVolume)
  }

  /** Begins no louder than what counts now, whatever the volume was on its way from. */
  const begin = async (id: AmbientSoundId, fadeSeconds: number): Promise<boolean> => {
    const most = phone.value?.volume ?? settings.settings.value.ambientVolume
    if (level > most) arriveAt(most)
    const unlocked = await player.play(id, fadeSeconds, level / 100)
    // What didn't begin didn't take the volume along.
    if (!unlocked || !player.isPlaying()) player.setVolume(level / 100)
    return unlocked
  }

  // Resolves false when audio is blocked pending a user gesture.
  const selectSound = async (id: AmbientSoundId): Promise<boolean> => {
    // From a phone's sound to the plan's own, asleep children hear no jump.
    const fades = phone.value !== null && isPlaying.value
    endPhone()
    settings.updateAmbientSound(id)
    return start(id, fades ? PHONE_FADE_SECONDS : 0)
  }
  /** The sound that was to play, after a reload or once a tap allows it: a phone's stays a phone's. */
  const playAgain = (id: AmbientSoundId): Promise<boolean> => {
    if (phone.value?.sound !== id) settings.updateAmbientSound(id)
    if (!phone.value) return start(id, 0)
    // From the lower of a phone's volume and the saved one, and slowly.
    const saved = settings.settings.value.ambientVolume
    const to = phone.value.volume ?? saved
    setLevel(Math.min(level, saved, to))
    if (level < to) glide(to)
    return start(id, PHONE_FADE_SECONDS)
  }
  const start = async (id: AmbientSoundId, fadeSeconds: number): Promise<boolean> => {
    const resumeEndsAt = (interruptedSound.value === id ? sleepTimerEndsAt.value : null)
      ?? (blockedResume?.id === id ? blockedResume.endsAt : null)
    blockedResume = null
    interruptedSound.value = null
    endFading()
    noteLightSound('ambient', true)
    const unlocked = await begin(id, fadeSeconds)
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
    endPhone()
    halt(0)
  }
  const halt = (fadeSeconds: number): void => {
    blockedResume = null
    void (fadeSeconds ? player.fadeOutAndStop(fadeSeconds) : player.stop())
    fadesFor(fadeSeconds)
    activeSoundId.value = null
    isPlaying.value = false
    interruptedSound.value = null
    clearSleepTimer()
  }

  // --- From a phone (composables/useRemoteSound.ts, which checks the values)
  /** False if the browser wants a tap here first: nothing changed then. Null if something else came in between. */
  const playFromPhone = async (id: AmbientSoundId, until: number): Promise<boolean | null> => {
    if (isPlaying.value && activeSoundId.value === id) return true
    noteLightSound('ambient', true)
    const unlocked = await begin(id, PHONE_FADE_SECONDS)
    if (!unlocked || player.currentId() !== id) {
      if (!isPlaying.value) fadesFor(0)
      return unlocked ? null : false
    }
    endFading()
    blockedResume = null
    interruptedSound.value = null
    setPhone({ ...phone.value, sound: id, until })
    activeSoundId.value = id
    isPlaying.value = true
    armSleepTimer(settings.settings.value.sleepTimerMinutes)
    return true
  }
  const stopFromPhone = (until: number): void => {
    setPhone({ ...phone.value, sound: null, until })
    halt(PHONE_FADE_SECONDS)
  }
  const setVolumeFromPhone = (volume: number, until: number): void => {
    setPhone({ ...phone.value, volume, until })
    glideTo(volume)
  }

  // Explicitly turn sound off in the picker: stop and forget the selection.
  const stopSound = (): void => {
    stopPlayback()
    settings.updateAmbientSound(null)
  }

  const setVolume = (value: number): void => {
    if (phone.value?.volume !== undefined) setPhone({ ...phone.value, volume: undefined })
    settings.updateAmbientVolume(value)
    setLevel(value)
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
    /** What counts now, of 100: a phone's, or the saved one. */
    volume: computed(() => phone.value?.volume ?? settings.settings.value.ambientVolume),
    /** On its way to `volume`. */
    isGliding: readonly(isGliding),
    fromPhone: readonly(phone),
    endPhone,
    playFromPhone,
    stopFromPhone,
    setVolumeFromPhone,
    playAgain,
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

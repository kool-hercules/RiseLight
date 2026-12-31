import { MonitorAudio, usesNativeMonitorAudio } from './nativeMonitorAudio'

// The iPhone app gives the phone's sound back to other apps once the monitor or
// the microphone is done, which can take it a minute. A light sound or the
// chime plays from this page, where the app can't see it: told of it, the app waits.

const playing = new Set<string>()
let told = false

/** Say it before the sound starts, and once its fade is over. A no-op outside the iPhone app. */
export const noteLightSound = (what: 'ambient' | 'chime', plays: boolean): void => {
  if (plays) playing.add(what)
  else playing.delete(what)
  const now = playing.size > 0
  if (now === told || !usesNativeMonitorAudio()) return
  told = now
  try {
    void MonitorAudio.setLightSound({ playing: now }).catch(() => undefined)
  } catch {
    // Never let this stop the sound.
  }
}

import type { AmbientSoundId, LightState, Settings } from '../../types'
import { AMBIENT_SOUNDS } from '../ambient'
import { isSleepPhase } from '../modes'
import { resolvePhase, type Override } from '../routine'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from '../safeStorage'
import { isRecord } from '../settings'

// What a phone changed about the nursery's sound, and when the plan takes over.

export interface PhoneSound {
  /** What it started, or null: it stopped the sound. Absent while the plan's own goes on. */
  sound?: AmbientSoundId | null
  volume?: number
  /** Not after this, also if the page was closed meanwhile. */
  until: number
}
const KEY = 'riselight-remote-sound-v1'
const LEVEL_KEY = 'riselight-sound-level-v1'
/** With no plan ahead. */
export const HOLDS_AT_MOST_MS = 12 * 60 * 60_000

export const isSound = (value: unknown): value is AmbientSoundId => AMBIENT_SOUNDS.some(({ id }) => id === value)
export const isVolume = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100

export const keepPhoneSound = (kept: PhoneSound | null): void => {
  if (kept) safeSetItem(getBrowserStorage(), KEY, JSON.stringify(kept))
  else safeRemoveItem(getBrowserStorage(), KEY)
}
/** What a page that was just loaded goes on with. */
export const readPhoneSound = (now = Date.now()): PhoneSound | null => {
  try {
    const kept: unknown = JSON.parse(safeGetItem(getBrowserStorage(), KEY) ?? 'null')
    if (!isRecord(kept) || typeof kept.until !== 'number' || kept.until <= now || kept.until > now + 8 * 24 * 60 * 60_000) return null
    return {
      until: kept.until,
      ...((kept.sound === null || isSound(kept.sound)) && { sound: kept.sound }),
      ...(isVolume(kept.volume) && { volume: kept.volume })
    }
  } catch {
    return null
  }
}

/** Where the volume set out from, while it is on its way to another. */
export const keepLevel = (level: number | null): void => {
  if (level === null) safeRemoveItem(getBrowserStorage(), LEVEL_KEY)
  else safeSetItem(getBrowserStorage(), LEVEL_KEY, String(level))
}
export const readLevel = (): number | null => {
  const level = Number(safeGetItem(getBrowserStorage(), LEVEL_KEY) ?? NaN)
  return level >= 0 && level <= 100 ? level : null
}

export interface PlannedSound { at: number; what: 'starts' | 'stops' }
/** When the plan next starts or stops the sound: the rules of useRoutineAudio.ts, ahead of time. */
export const nextPlannedSound = (now: Date, settings: Settings, override: Override | null): PlannedSound | null => {
  let phase = resolvePhase(now, settings, override)
  let before: LightState = phase.state
  // A day has at most a handful; a week without a bedtime ends by itself.
  for (let looked = 0; looked < 12 && phase.phaseEnd !== null; looked++) {
    const at = phase.phaseEnd
    phase = resolvePhase(new Date(at), settings, override)
    const { state } = phase
    if (state !== before) {
      if ((state === 'bedtime') || (state === 'night' && !isSleepPhase(before))) return { at, what: 'starts' }
      if (state === 'awake' || (state === 'inactive' && before !== 'awake')) return { at, what: 'stops' }
    }
    before = state
  }
  return null
}

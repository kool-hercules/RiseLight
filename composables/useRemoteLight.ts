import { computed, onScopeDispose, readonly, shallowRef, watch, type Ref } from 'vue'
import type { LightState, Settings } from '../types'
import type { NightLightRuntime } from './useNightLight'
import { LIGHT_STATES, parseOverride } from '../utils/override'
import { colorsFor } from '../utils/roomControl/lightColors'
import { createLightFade, type ShownLight } from '../utils/roomControl/lightFade'
import { LOWEST_LEVEL, MOST_AT_ONCE, readLightChange, type LightNow, type Refusal } from '../utils/roomControl/messages'
import type { ControlledPart } from '../utils/roomControl/nursery'
import { resolvePhase, type Override, type ResolvedPhase } from '../utils/routine'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem, type StorageLike } from '../utils/safeStorage'
import { isRecord } from '../utils/settings'

// The night light, changed from a phone. On and off are the same as at the
// iPad, so the plan goes on: a light switched off comes back with the sunrise.
// Brightness and colour hold until the plan's next change and are never saved
// in Settings. Sound goes on as if nobody had touched the light. Whoever changes
// something at the iPad itself takes over at once.

export const REMOTE_LIGHT_KEY = 'riselight-remote-light-v1'
const STEP_MS = 200
/** For this long, "on" undoes the "off" of a nap. Later it means a night, as at the iPad. */
const UNDO_MS = 5 * 60_000

interface Kept {
  /** Brightness and colour, for this one part of the plan. */
  phase?: { key: string; level?: number; color?: string }
  /** A phone switched the light: what was in force before, which sound still follows. */
  before?: { override: Override | null }
  /** The nap that a phone's last "off" ended, and when. */
  undo?: { nap: Override; at: number }
  /** A phone changed the light since anybody was here: the screen, and with it the monitor, stays on. */
  awake: true
}
/** With what the screen showed, while that was on its way: a page that is loaded again goes on from there. */
interface Stored { kept: Kept; shown: ShownLight | null }

const keyOf = (phase: ResolvedPhase): string => `${phase.state}@${phase.phaseStart}`
const isLit = (state: LightState): boolean => state !== 'inactive'

const readShown = (value: unknown): ShownLight | null => {
  if (!isRecord(value)) return null
  const { state, brightness, scene } = value
  const { color } = readLightChange({ color: String(value.color).toLowerCase() }) ?? {}
  const part = (number: unknown): number is number => typeof number === 'number' && number >= 0 && number <= 1
  return color && LIGHT_STATES.includes(state as LightState) && part(brightness) && part(scene)
    ? { state: state as LightState, color, brightness, scene }
    : null
}
const read = (storage: StorageLike | null): Stored | null => {
  try {
    const stored: unknown = JSON.parse(safeGetItem(storage, REMOTE_LIGHT_KEY) ?? 'null')
    if (!isRecord(stored) || stored.awake !== true) return null
    const kept: Kept = { awake: true }
    if (isRecord(stored.phase) && typeof stored.phase.key === 'string') {
      const { level } = readLightChange({ level: stored.phase.level }) ?? {}
      const { color } = readLightChange({ color: stored.phase.color }) ?? {}
      kept.phase = { key: stored.phase.key, level, color }
    }
    if (isRecord(stored.before)) kept.before = { override: parseOverride(stored.before.override) }
    if (isRecord(stored.undo) && typeof stored.undo.at === 'number') {
      const nap = parseOverride(stored.undo.nap)
      if (nap) kept.undo = { nap, at: stored.undo.at }
    }
    return { kept, shown: readShown(stored.shown) }
  } catch {
    return null
  }
}

export const useRemoteLight = (
  runtime: NightLightRuntime,
  settings: Readonly<Ref<Settings>>,
  storage: StorageLike | null = getBrowserStorage()
) => {
  const stored = read(storage)
  const kept = shallowRef<Kept | null>(stored?.kept ?? null)
  const fading = shallowRef<ShownLight | null>(null)
  const store = (): void => {
    if (kept.value) safeSetItem(storage, REMOTE_LIGHT_KEY, JSON.stringify({ ...kept.value, shown: fading.value ?? undefined }))
    else safeRemoveItem(storage, REMOTE_LIGHT_KEY)
  }
  const keep = (next: Kept | null): void => {
    kept.value = next
    store()
  }

  const chosen = computed(() => kept.value?.phase?.key === keyOf(runtime.phase.value) ? kept.value.phase : null)
  /** Where the light is, or is on its way to. */
  const target = computed(() => {
    const phase = runtime.previewMode.value ? null : chosen.value
    return {
      state: runtime.currentState.value,
      color: phase?.color ?? runtime.displayColor.value,
      brightness: phase?.level !== undefined ? phase.level / 100 : runtime.displayBrightness.value
    }
  })

  // --- On its way there
  let fade: ReturnType<typeof createLightFade> | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let steppedAt = 0
  const stopFade = (): void => {
    if (timer) clearInterval(timer)
    timer = null
    fade = null
    fading.value = null
  }
  const startFade = (from: Omit<ShownLight, 'scene'> & { scene?: number }): void => {
    if (fade) return
    const shown = { scene: isLit(from.state) ? 1 : 0, ...from }
    fade = createLightFade(shown)
    fading.value = shown
    steppedAt = performance.now()
    timer = setInterval(() => {
      const at = performance.now()
      // A page that was asleep must not jump there either.
      const there = fade!.step(Math.min(1, (at - steppedAt) / 1_000), target.value)
      steppedAt = at
      if (there) stopFade()
      else fading.value = fade!.shown()
      store()
    }, STEP_MS)
  }
  // Loaded again on the way: on from there, or from where it was going if that is darker.
  if (stored?.shown) startFade({ ...stored.shown, brightness: Math.min(stored.shown.brightness, isLit(target.value.state) ? target.value.brightness : 0) })

  /** Somebody at the iPad decides now. */
  const here = (): void => {
    stopFade()
    if (kept.value) keep(null)
  }

  let changing = false
  const change = (set: unknown): Refusal | null => {
    const wanted = readLightChange(set)
    if (!wanted) return 'value'
    runtime.refresh()
    const now = light()
    if (wanted.on !== undefined) {
      if (wanted.on === isLit(runtime.currentState.value)) return null
    } else if (wanted.level !== undefined) {
      if (now.level === null) return 'not-now'
      if (wanted.level < Math.min(LOWEST_LEVEL, now.level) || Math.abs(wanted.level - now.level) > MOST_AT_ONCE) return 'value'
    } else {
      if (!now.colors.length) return 'not-now'
      if (!now.colors.includes(wanted.color!)) return 'value'
    }
    startFade(target.value)
    changing = true
    try {
      if (wanted.on !== undefined) {
        const before = kept.value?.before ?? { override: runtime.override.value as Override | null }
        const at = runtime.currentTime.value.getTime()
        const ended = runtime.override.value as Override | null
        const last = kept.value?.undo
        if (!wanted.on) runtime.turnOffForNow()
        else if (!last || at < last.at || at - last.at > UNDO_MS || !runtime.resumeNap(last.nap)) runtime.startNow()
        keep({ awake: true, before, ...(!wanted.on && ended?.kind === 'nap' && { undo: { nap: ended, at } }) })
      } else {
        keep({ ...kept.value, awake: true, phase: { ...chosen.value, ...wanted, key: keyOf(runtime.phase.value) } })
      }
    } finally {
      changing = false
    }
    return null
  }

  // The plan takes over from a phone: that fades too.
  watch([target, () => keyOf(runtime.phase.value), kept], ([, key, now], [last, lastKey, before]) => {
    if (changing || key === lastKey || !now || now !== before) return
    if (now.before || now.phase?.key === lastKey) startFade(last)
  }, { flush: 'sync' })
  // A light a phone switched on in the daytime makes way for tonight's story time.
  watch(() => runtime.phase.value.base, base => {
    if (kept.value?.before && runtime.override.value?.kind === 'on' && isLit(base)) runtime.cancelOverride()
  }, { flush: 'sync', immediate: true })
  // Settings changed at the iPad count at once.
  watch(() => JSON.stringify([settings.value.brightness, settings.value.colors]), () => {
    stopFade()
    if (kept.value) keep({ ...kept.value, phase: undefined })
  }, { flush: 'sync' })

  // --- Sound
  const soundState = computed<LightState>(() => {
    const state = runtime.currentState.value
    const before = kept.value?.before
    if (!before) return state
    const without = resolvePhase(runtime.currentTime.value as Date, settings.value, before.override).state
    // A night that a phone began ends as any other.
    return !isLit(without) && (state === 'wake' || state === 'awake') ? state : without
  })
  /** What was decided about the plan by hand, as far as the sound follows it. */
  const soundOverride = computed(() => kept.value?.before ? kept.value.before.override : runtime.override.value as Override | null)
  watch([soundState, runtime.currentState], ([sound, state]) => {
    if (kept.value?.before && sound === state) keep({ ...kept.value, before: undefined })
  }, { immediate: true })

  const phaseAfter = (): number | null => {
    const phase = runtime.phase.value
    if (kept.value?.before && phase.override?.kind === 'on') {
      const planned = resolvePhase(runtime.currentTime.value as Date, settings.value, null).phaseEnd
      return planned === null || phase.phaseEnd === null ? phase.phaseEnd : Math.min(planned, phase.phaseEnd)
    }
    if (phase.phaseEnd === null || isLit(phase.state)) return phase.phaseEnd
    const after = resolvePhase(new Date(phase.phaseEnd), settings.value, runtime.override.value as Override | null)
    return isLit(after.state) ? phase.phaseEnd : after.phaseEnd
  }
  const light = (): LightNow => {
    const { state } = runtime.phase.value
    const still = state === 'inactive' || state === 'wake' ? null : state
    const saved = still && settings.value.colors[still].toLowerCase()
    return {
      phase: state,
      level: still && Math.round(chosen.value?.level ?? settings.value.brightness[still]),
      color: saved && (chosen.value?.color ?? saved),
      colors: saved ? colorsFor(state, saved, settings.value.colors) : [],
      next: phaseAfter()
    }
  }

  onScopeDispose(stopFade)

  return {
    /** For whoever paints it. The same as the plan's own while no phone changed anything. */
    color: computed(() => fading.value && !runtime.previewMode.value ? fading.value.color : target.value.color),
    brightness: computed(() => fading.value && !runtime.previewMode.value ? fading.value.brightness : target.value.brightness),
    state: computed(() => fading.value?.state ?? target.value.state),
    /** How much of the picture shows; null for the usual. */
    scene: computed(() => fading.value && !runtime.previewMode.value ? fading.value.scene : null),
    /** Of 100, for the slider at the iPad. Null while the light is off. */
    level: computed(() => isLit(runtime.currentState.value) ? chosen.value?.level ?? settings.value.brightness[runtime.currentState.value as Exclude<LightState, 'inactive'>] : null),
    /** Another one with each step on the way; null once it is there. */
    fading: readonly(fading),
    keepsAwake: computed(() => kept.value !== null),
    soundState,
    soundOverride,
    here,
    part: { now: light, change } satisfies ControlledPart<LightNow>
  }
}
export type RemoteLight = ReturnType<typeof useRemoteLight>

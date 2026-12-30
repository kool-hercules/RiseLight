import { computed, ref } from 'vue'
import { getBrowserStorage } from '../utils/safeStorage'

export const NIGHT_VIEW_STORAGE_KEY = 'riselight-monitor-night-view'

export type NightViewLevel = 'off' | 'on' | 'strong'

export const NIGHT_VIEW_LEVELS: readonly NightViewLevel[] = ['off', 'on', 'strong']

export const NIGHT_VIEW_LABELS: Record<NightViewLevel, string> = { off: 'Off', on: 'On', strong: 'Strong' }

// Display-only brightening for the parent's screen; the nursery's stream is
// untouched. A gamma curve, not a multiplier: the old brightness(2.2) lifted
// shadows only 2x and blew out everything above ~0.45, while a gamma below 1
// lifts the darkest values the most and never clips. Each level first drops
// the bottom few percent (`intercept`), which is mostly sensor noise in a dark
// room and would otherwise turn black into milky grey, then applies the curve.
//   source level   0.02  0.05  0.10  0.20  0.40  0.80
//   On             .08   .17   .27   .41   .60   .89
//   Strong         .00   .22   .35   .50   .69   .92
// Strong is greyscale: colour noise is the worst of a dark frame.
export interface NightViewCurve {
  slope: number
  intercept: number
  exponent: number
  saturation: number
}

export const NIGHT_VIEW_CURVES: Record<Exclude<NightViewLevel, 'off'>, NightViewCurve> = {
  on: { slope: 1.02, intercept: -0.01, exponent: 0.55, saturation: 0.5 },
  strong: { slope: 1.05, intercept: -0.03, exponent: 0.4, saturation: 0 }
}

export const nightViewFilterId = (level: Exclude<NightViewLevel, 'off'>): string => `riselight-night-view-${level}`

/** The curve behind a picture's filter. */
export const nightViewCurveOf = (filter?: string): NightViewCurve | undefined =>
  (['on', 'strong'] as const).filter(level => filter === `url(#${nightViewFilterId(level)})`).map(level => NIGHT_VIEW_CURVES[level])[0]

/** What a source level (0-1, sRGB) is shown as: the SVG filter's maths. */
export const applyNightViewCurve = (curve: NightViewCurve, value: number): number => {
  const linear = Math.min(1, Math.max(0, curve.slope * value + curve.intercept))
  return linear ** curve.exponent
}

const read = (): NightViewLevel => {
  try {
    const stored = getBrowserStorage()?.getItem(NIGHT_VIEW_STORAGE_KEY)
    // '1' is what the earlier on/off toggle stored.
    return stored === '2' ? 'strong' : stored === '1' ? 'on' : 'off'
  } catch {
    return 'off'
  }
}

const write = (level: NightViewLevel): void => {
  try {
    getBrowserStorage()?.setItem(NIGHT_VIEW_STORAGE_KEY, level === 'strong' ? '2' : level === 'on' ? '1' : '0')
  } catch {
    // Private mode or a full quota: the choice just lasts until reload.
  }
}

export const useNightView = () => {
  const level = ref<NightViewLevel>(read())
  const cycle = (): void => {
    level.value = NIGHT_VIEW_LEVELS[(NIGHT_VIEW_LEVELS.indexOf(level.value) + 1) % NIGHT_VIEW_LEVELS.length]
    write(level.value)
  }
  return {
    level,
    enabled: computed(() => level.value !== 'off'),
    label: computed(() => NIGHT_VIEW_LABELS[level.value]),
    cycle,
    filter: computed(() => (level.value === 'off' ? undefined : `url(#${nightViewFilterId(level.value)})`))
  }
}

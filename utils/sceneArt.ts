import type { LightMode, LightState } from '../types'

// How the kid picture (a painted bunny in its bedroom, one painting per phase)
// sits on the light. Pure so the tuning is testable without a DOM.
//
// The paintings are shown in two layers: a luminance-only copy multiplied by
// the current light colour, and the true-colour painting on top. At story time
// and through the night only the tinted copy shows, so the picture always
// matches the light (a red night stays red). Across the wake ramp the real
// colours fade in, fully at okay-to-get-up.

export const SCENE_MODES: readonly LightMode[] = ['bedtime', 'night', 'wake', 'awake']

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

const smoothstep = (value: number): number => {
  const x = clamp01(value)
  return x * x * (3 - 2 * x)
}

// The painted mornings still read as "almost" until the very end of the ramp:
// colour eases in and tops out below full until okay-to-get-up.
const WAKE_COLOUR_CEILING = 0.85

const HEX = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i

const channels = (hex: string): [number, number, number] | null => {
  const match = HEX.exec(hex)
  return match ? [1, 2, 3].map(index => parseInt(match[index], 16) / 255) as [number, number, number] : null
}

// How far a colour is from grey (0 = white/grey, 1 = fully saturated).
export const colourChroma = (hex: string): number => {
  const rgb = channels(hex)
  return rgb ? Math.max(...rgb) - Math.min(...rgb) : 1
}

// A near-white light (the warm-white night default) would turn a tinted
// painting into flat grey, so some of the painting's own colour shows through.
// A saturated light (red, amber) keeps the picture in its own colour.
const WHITE_LIGHT_COLOUR = 0.45
const WHITE_CHROMA_LIMIT = 0.75
const WHITE_CHROMA_RANGE = 0.5

const whiteLightColourAmount = (lightColor: string): number =>
  clamp01((WHITE_CHROMA_LIMIT - colourChroma(lightColor)) / WHITE_CHROMA_RANGE) * WHITE_LIGHT_COLOUR

// 0 = only the light-tinted copy, 1 = the true-colour painting.
export const sceneColourAmount = (scene: LightState, progress: number, lightColor = '#ff0000'): number => {
  if (scene === 'awake') {
    return 1
  }
  const resting = whiteLightColourAmount(lightColor)
  if (scene === 'wake') {
    return resting + (WAKE_COLOUR_CEILING - resting) * smoothstep(progress)
  }
  return resting
}

// Story time is the wind-down: the bright cream room is held well below the
// rest so it reads as a soft, dim picture rather than a lit panel.
const STORY_DIMMING = 0.45
const OPACITY_FLOOR = 0.3
const OPACITY_PER_BRIGHTNESS = 1.2
const OPACITY_CEILING = 0.92
const MUTED_OPACITY = 0.06

// Follows the light's brightness (0..1) but never vanishes while lit, so the
// picture stays readable at the dimmest night setting.
export const sceneOpacity = (scene: LightState, brightness: number, muted: boolean): number => {
  if (muted) {
    return MUTED_OPACITY
  }
  const base = Math.min(OPACITY_CEILING, OPACITY_FLOOR + clamp01(brightness) * OPACITY_PER_BRIGHTNESS)
  return scene === 'bedtime' ? base * STORY_DIMMING : base
}

// WCAG relative luminance of a #rrggbb colour (0..1); unknown input counts as
// mid-grey so the lift stays moderate.
export const relativeLuminance = (hex: string): number => {
  const rgb = channels(hex)
  if (!rgb) {
    return 0.5
  }
  const [r, g, b] = rgb.map(channel =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  )
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

// Multiplying by a dark light colour (deep red) crushes the painting's
// mid-tones, so the tinted copy is brightened in proportion: a warm white needs
// almost nothing, a red about 1.6x for the bunny to stay readable. The night
// painting is the darkest of the four and gets a little more. Story time is
// held back so the cream room stays a soft, dim picture.
const LIFT_PER_DARKNESS = 0.65
const NIGHT_LIFT_PER_DARKNESS = 0.85
const STORY_LIFT = 0.9

export const sceneTintLift = (scene: LightState, lightColor: string): number => {
  const darkness = 1 - clamp01(relativeLuminance(lightColor))
  const lift = 1 + darkness * (scene === 'night' ? NIGHT_LIFT_PER_DARKNESS : LIFT_PER_DARKNESS)
  return scene === 'bedtime' ? lift * STORY_LIFT : lift
}

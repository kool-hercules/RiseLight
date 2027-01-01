import type { LightState, Settings } from '../../types'

// The colours a phone may choose. The iPad's own settings have any colour at
// all; from another room, in the dark, a few that suit a sleeping child will do.
// The one saved for this part of the plan is always among them.

const NIGHT_COLORS: Record<string, string> = {
  '#ffb347': 'Amber',
  '#ffe6c7': 'Warm white',
  '#ff7a3d': 'Orange',
  '#e5484d': 'Red'
}
export const colorName = (color: string): string => NIGHT_COLORS[color] ?? 'Your colour'

const parts = (color: string): number[] => [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16))
export const colorDistance = (one: string, other: string): number => {
  const [a, b] = [parts(one), parts(other)]
  return Math.hypot(...a.map((value, at) => value - b[at]!))
}
/** Closer than this, two can't be told apart across a dark room. */
const ALIKE = 70

/** None in the morning: there the colour says whether it is okay to get up. Never at night one that says so. */
export const colorsFor = (state: LightState, saved: string, colors: Settings['colors']): string[] => {
  if (state !== 'bedtime' && state !== 'night') return []
  const morning = [colors.wake, colors.awake].map(color => color.toLowerCase())
  return [saved, ...Object.keys(NIGHT_COLORS).filter(color => color !== saved && !morning.some(signal => colorDistance(signal, color) < ALIKE))]
}

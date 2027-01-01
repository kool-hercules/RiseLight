import type { LightState } from '../../types'
import { mixHex } from '../ramp'
import { colorDistance } from './lightColors'

// How the light gets from one state to another when a phone changed it, or when
// the plan takes over from a phone: slowly, as a child may be asleep under it.

/** What the screen shows. `brightness` and `scene` from 0 to 1; `scene` is how much of the picture shows. */
export interface ShownLight { state: LightState; color: string; brightness: number; scene: number }

const BRIGHTNESS_PER_SECOND = .05
const COLOR_SECONDS = 4
const SCENE_SECONDS = 4
/** Less than this is the plan's own slow change, as in the sunrise: followed at once. */
const SMALL = 12

const toward = (from: number, to: number, most: number): number => Math.abs(to - from) <= most ? to : from + Math.sign(to - from) * most

export const createLightFade = (from: ShownLight) => {
  let shown = from
  let color = { from: from.color, to: from.color, done: 1 }
  return {
    /** One step on the way to `target`. True once it is there. */
    step: (seconds: number, target: Omit<ShownLight, 'scene'>): boolean => {
      const lit = target.state !== 'inactive'
      // A light that goes off keeps its colour and its picture until it is dark.
      const wanted = lit ? target.color : shown.color
      if (shown.brightness === 0 && lit) color = { from: wanted, to: wanted, done: 1 }
      else if (colorDistance(wanted, color.to) > SMALL) color = { from: shown.color, to: wanted, done: 0 }
      else color.to = wanted
      color.done = Math.min(1, color.done + seconds / COLOR_SECONDS)
      const scene = toward(shown.scene, lit ? 1 : 0, seconds / SCENE_SECONDS)
      const brightness = toward(shown.brightness, lit ? target.brightness : 0, seconds * BRIGHTNESS_PER_SECOND)
      shown = {
        state: lit ? target.state : scene > 0 || brightness > 0 ? shown.state : 'inactive',
        color: mixHex(color.from, color.to, color.done),
        brightness,
        scene
      }
      return color.done === 1 && scene === (lit ? 1 : 0) && brightness === (lit ? target.brightness : 0)
    },
    shown: (): ShownLight => shown
  }
}

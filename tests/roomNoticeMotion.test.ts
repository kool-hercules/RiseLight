import { describe, expect, it } from 'vitest'
import { createMotionRule, MOTION_HEIGHT, MOTION_WIDTH } from '../utils/roomNotice/motionRule'
import { seeded } from './helpers/roomSounds'

// A made-up nursery: a patterned room, a child in it, a camera's noise and light that changes.

interface Scene {
  /** Where the child is, in pixels. */
  child?: number
  /** Light on everything: how strong, and added. */
  light?: number
  haze?: number
  /** A lamp from the side: 0 to 1. */
  lamp?: number
  /** The bright stripe of a passing car, in pixels from the left. */
  headlight?: number
  /** A mobile, turning. */
  mobile?: number
  noise?: number
  /** The iPad itself was pushed. */
  shift?: number
}

const createRoom = (seed = 3) => {
  const random = seeded(seed)
  const wall = Array.from({ length: 400 * 200 }, () => 0)
  const texture = Array.from({ length: 41 * 21 }, () => 40 + random() * 90)
  for (let y = 0; y < 200; y++) for (let x = 0; x < 400; x++) {
    const [cx, cy, fx, fy] = [Math.floor(x / 10), Math.floor(y / 10), x % 10 / 10, y % 10 / 10]
    const at = (dx: number, dy: number): number => texture[(cy + dy) * 41 + cx + dx]
    wall[y * 400 + x] = at(0, 0) * (1 - fx) * (1 - fy) + (cx < 40 ? at(1, 0) : 0) * fx * (1 - fy) + (cy < 19 ? at(0, 1) * (1 - fx) * fy + at(1, 1) * fx * fy : 0)
  }
  const normal = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
  return ({ child = 60, light = 1, haze = 0, lamp = 0, headlight, mobile = 0, noise = 2, shift = 0 }: Scene = {}): Float32Array => {
    const picture = new Float32Array(MOTION_WIDTH * MOTION_HEIGHT)
    for (let y = 0; y < MOTION_HEIGHT; y++) for (let x = 0; x < MOTION_WIDTH; x++) {
      let value = wall[y * 400 + x + shift]
      if (x >= child && x < child + 30 && y >= 45 && y < 70) value = 100 + 50 * Math.sin((x - child) / 3) * Math.cos(y / 4)
      if (x >= 110 && x < 140 && y < 20) value = 90 + 60 * Math.sin(x / 4 + mobile)
      // Furniture throws a shadow away from the lamp.
      value *= light * (1 + lamp * (x > 90 && x < 125 && y > 50 ? 0.2 : 1.5 * x / MOTION_WIDTH))
      if (headlight !== undefined && Math.abs(x - headlight) < 8) value *= 1.8
      picture[y * MOTION_WIDTH + x] = Math.max(0, Math.min(255, Math.round(value + haze + normal() * noise)))
    }
    return picture
  }
}

/** A child that is awake: here and there, a few pixels each time. */
const awake = (look: number): number => Math.round(66 + 5 * Math.sin(look * 1.3) + 4 * Math.sin(look * 0.47))

/** Twice a second. At which looks it says that something moves. */
const looks = (rule: ReturnType<typeof createMotionRule>, count: number, scene: (look: number) => Scene, room = createRoom()): number[] => {
  const moving: number[] = []
  for (let look = 0; look < count; look++) {
    rule.look(room(scene(look)))
    if (rule.moves()) moving.push(look)
  }
  return moving
}

describe('movement in a room', () => {
  it('is a child that goes on moving for a few seconds', () => {
    const rule = createMotionRule()
    const moving = looks(rule, 40, look => ({ child: look < 10 ? 60 : awake(look) }))
    expect(moving[0]).toBeGreaterThanOrEqual(18)
    expect(moving[0]).toBeLessThanOrEqual(26)
    expect(rule.dark()).toBe(false)
  })

  it('is also seen in little light, with a noisy picture', () => {
    expect(looks(createMotionRule(), 40, look => ({ child: look < 10 ? 60 : awake(look), light: 0.3, noise: 3 })).length).toBeGreaterThan(0)
  })

  it('is rocking to and fro, at any pace', () => {
    for (const every of [2.2, 3.4, 4, 6, 8]) {
      expect(looks(createMotionRule(), 40, look => ({ child: 60 + Math.round(6 * Math.sin(2 * Math.PI * look / every + 1)) })).length, `every ${every / 2} s`).toBeGreaterThan(0)
    }
  })

  it('is not one short twitch, or turning over in a second', () => {
    expect(looks(createMotionRule(), 60, look => ({ child: look < 20 ? 60 : look < 22 ? 70 : 64 }))).toEqual([])
  })

  it('is not a still room, however noisy its picture', () => {
    for (const noise of [0, 2, 8, 15]) expect(looks(createMotionRule(), 200, () => ({ noise })), `noise ${noise}`).toEqual([])
  })

  const lights: Record<string, (look: number) => Scene> = {
    'a dimmer or a sunrise': look => ({ light: 0.4 + look / 80 }),
    'a lamp switched on and off': look => ({ lamp: look >= 20 && look < 50 ? 1 : 0 }),
    'a door opened on a lit landing, and the camera adapting': look => ({ lamp: look >= 20 ? 0.8 : 0, light: look < 20 ? 1 : Math.max(0.6, 1 - (look - 20) * 0.08), haze: look < 20 ? 0 : 12 }),
    'light that flickers all the time': look => ({ light: 1 + 0.4 * Math.sin(look) }),
    'the headlights of a passing car': look => ({ headlight: look >= 20 && look < 25 ? (look - 20) * 35 : undefined }),
    'a flash': look => ({ light: look === 30 ? 3 : 1 })
  }
  for (const [name, scene] of Object.entries(lights)) {
    it(`is not ${name}`, () => {
      expect(looks(createMotionRule(), 80, scene)).toEqual([])
    })
  }

  it('is not the iPad being pushed', () => {
    expect(looks(createMotionRule(), 60, look => ({ shift: look >= 20 && look < 40 ? look * 5 % 60 : 0 }))).toEqual([])
  })

  it('is seen while a mobile turns, which itself is told only at first', () => {
    const rule = createMotionRule()
    const room = createRoom()
    const first = looks(rule, 700, look => ({ mobile: look }), room)
    expect(first.length).toBeGreaterThan(0)
    expect(looks(rule, 300, look => ({ mobile: look }), room)).toEqual([])
    expect(looks(rule, 60, look => ({ mobile: look, child: awake(look) }), room).length).toBeGreaterThan(0)
  })

  it('says when it is too dark to tell', () => {
    for (const scene of [{ light: 0, noise: 1 }, { light: 0.02, noise: 3 }, { light: 0, haze: 20, noise: 6 }]) {
      const rule = createMotionRule()
      expect(looks(rule, 40, look => ({ ...scene, child: awake(look) }))).toEqual([])
      expect(rule.dark()).toBe(true)
      looks(rule, 10, () => ({}))
      expect(rule.dark()).toBe(false)
    }
  })
})

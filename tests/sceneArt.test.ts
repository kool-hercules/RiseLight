import { describe, expect, it } from 'vitest'
import { createDefaultSettings } from '../utils/settings'
import { colourChroma, relativeLuminance, sceneColourAmount, sceneOpacity, sceneTintLift } from '../utils/sceneArt'

describe('scene art tuning', () => {
  it('keeps the night and story time tinted to the light, and brings colour back with the morning', () => {
    expect(sceneColourAmount('bedtime', 0.5)).toBe(0)
    expect(sceneColourAmount('night', 1)).toBe(0)
    expect(sceneColourAmount('wake', 0)).toBe(0)
    expect(sceneColourAmount('wake', 0.5)).toBeGreaterThan(0)
    expect(sceneColourAmount('wake', 1)).toBeLessThan(1)
    expect(sceneColourAmount('awake', 0)).toBe(1)
  })

  it('lets some real colour through under a near-white light, none under a saturated one', () => {
    const warmWhite = createDefaultSettings().colors.night
    expect(sceneColourAmount('night', 0.5, warmWhite)).toBeGreaterThan(0.3)
    expect(sceneColourAmount('night', 0.5, warmWhite)).toBeLessThan(0.5)
    expect(sceneColourAmount('night', 0.5, '#ff3b30')).toBe(0)
    expect(sceneColourAmount('wake', 1, warmWhite)).toBeCloseTo(0.85)
    expect(colourChroma('#ffffff')).toBe(0)
    expect(colourChroma('nope')).toBe(1)
  })

  it('rises steadily through the wake ramp', () => {
    let previous = -1
    for (let step = 0; step <= 10; step += 1) {
      const amount = sceneColourAmount('wake', step / 10)
      expect(amount).toBeGreaterThanOrEqual(previous)
      previous = amount
    }
  })

  it('holds story time well below the other phases at the default brightness', () => {
    const { brightness } = createDefaultSettings()
    const story = sceneOpacity('bedtime', brightness.bedtime / 100, false)
    const night = sceneOpacity('night', brightness.night / 100, false)
    expect(story).toBeLessThan(night)
    expect(story).toBeLessThan(0.45)
  })

  it('never vanishes while lit, never glares, and steps back under the parent controls', () => {
    expect(sceneOpacity('night', 0, false)).toBeGreaterThan(0.25)
    expect(sceneOpacity('awake', 1, false)).toBeLessThanOrEqual(0.92)
    expect(sceneOpacity('awake', 1, true)).toBeLessThan(0.1)
  })

  it('brightens the tinted painting more for a dark light colour than for a white one', () => {
    const red = sceneTintLift('night', '#ff3b30')
    const warmWhite = sceneTintLift('night', createDefaultSettings().colors.night)
    expect(red).toBeGreaterThan(warmWhite)
    expect(warmWhite).toBeLessThan(1.2)
    expect(red).toBeLessThan(1.8)
    expect(sceneTintLift('wake', '#ffffff')).toBe(1)
    expect(sceneTintLift('bedtime', '#ffffff')).toBeLessThan(1)
  })

  it('reads luminance from hex and treats junk as mid-grey', () => {
    expect(relativeLuminance('#000000')).toBe(0)
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1)
    expect(relativeLuminance('nope')).toBe(0.5)
  })
})

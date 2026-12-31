import { beforeEach, describe, expect, it } from 'vitest'
import { createLoudRule, isCryLike, soundMoment, type LoudSound, type SoundMoment } from '../utils/roomNotice/loudRule'
import { createNoticeLimits, type Notice } from '../utils/roomNotice/noticeLimits'
import { createSound, seeded } from './helpers/roomSounds'

// The cases of LoudRoomTests.swift (ios/MonitorCore), which has the same rule.

/** Out for most of a second, then a breath. */
const breath = (at: number): boolean => at < 0.7
const CRY = { pitch: 450, on: breath }

let sound = createSound()
let rule = createLoudRule()
beforeEach(() => {
  sound = createSound()
  rule = createLoudRule()
})

/** The second at which the room got loud, if it did. */
const loudAfter = (seconds: number, next: (second: number) => SoundMoment[]): number | null => {
  for (let second = 1; second <= seconds; second++) {
    rule.hear(next(second - 1))
    if (rule.sound()) return second
  }
  return null
}
const starts = (seconds: number, next: (second: number) => SoundMoment[]): number[] => {
  const found: number[] = []
  for (let second = 0; second < seconds; second++) {
    const before = rule.sound()
    rule.hear(next(second))
    if (rule.sound() && !before) found.push(second)
  }
  return found
}
const settle = (noise = -65): void => expect(loudAfter(20, () => sound.second({ noise }))).toBeNull()
const between = (value: number | null, from: number, to: number): void => {
  expect(value).not.toBeNull()
  expect(value).toBeGreaterThanOrEqual(from)
  expect(value).toBeLessThanOrEqual(to)
}

describe('a loud room', () => {
  it('is loud after about ten seconds of crying, also over white noise', () => {
    settle()
    between(loudAfter(20, () => sound.second(CRY)), 6, 12)
    expect(rule.sound()).toBe('crying')
    sound = createSound()
    rule = createLoudRule()
    settle(-38)
    between(loudAfter(20, () => sound.second({ ...CRY, noise: -38 })), 6, 20)
  })

  it('is not loud for a few seconds of crying, one bang, or something quiet', () => {
    settle()
    expect(loudAfter(5, () => sound.second(CRY))).toBeNull()
    expect(loudAfter(60, () => sound.second())).toBeNull()
    expect(loudAfter(1, () => sound.second({ level: -6, on: at => at < 0.3 }))).toBeNull()
    expect(loudAfter(60, () => sound.second())).toBeNull()
    rule = createLoudRule()
    settle(-80)
    expect(loudAfter(60, () => sound.second({ ...CRY, noise: -80, level: -60 }))).toBeNull()
  })

  it('is loud with other noise, or a low voice, only after thirty seconds', () => {
    for (const pitch of [0, 120]) {
      sound = createSound()
      rule = createLoudRule()
      settle()
      between(loudAfter(60, () => sound.second({ pitch, on: breath })), 30, 45)
      expect(rule.sound()).toBe('noise')
    }
  })

  it('gets used to a fan that is switched on', () => {
    for (let second = 0; second < 90; second++) rule.hear(sound.steady(-65))
    between(loudAfter(60, () => sound.steady(-30)), 30, 33)
    for (let second = 0; second < 60; second++) rule.hear(sound.steady(-30))
    expect(loudAfter(1800, () => sound.steady(-30))).toBeNull()
  })

  it('tells of a heater that comes and goes only the first time, and never of a fan that was already on', () => {
    expect(starts(5400, second => sound.steady(second % 1200 >= 900 ? -30 : -65))).toHaveLength(1)
    rule = createLoudRule()
    expect(loudAfter(600, () => sound.steady(-30))).toBeNull()
  })

  it('stays loud for as long as crying lasts, and is over soon after', () => {
    settle()
    expect(starts(150, second => sound.second({ pitch: 450, on: at => second % 4 !== 3 || at < 0.8 }))).toHaveLength(1)
    expect(rule.sound()).toBe('crying')
    for (let second = 0; second < 46; second++) rule.hear(sound.second())
    expect(rule.sound()).toBeNull()
  })

  it('hears crying over a fan that was loud, and right after a louder one went off', () => {
    settle()
    for (let second = 0; second < 70; second++) rule.hear(sound.second({ noise: -38 }))
    expect(rule.sound()).toBeNull()
    expect(loudAfter(20, () => sound.second({ ...CRY, noise: -38 }))).not.toBeNull()
    rule = createLoudRule()
    for (let second = 0; second < 90; second++) rule.hear(sound.steady(-30))
    between(loudAfter(15, second => second % 5 < 2 ? sound.steady(-65) : Array.from({ length: 10 }, () => ({ level: -35, cryLike: true }))), 1, 12)
    expect(rule.sound()).toBe('crying')
  })

  it('knows after a break what is usual, but not what was just heard', () => {
    for (let second = 0; second < 200; second++) rule.hear(sound.steady(-30))
    rule.forgetRecent()
    expect(loudAfter(300, () => sound.steady(-30))).toBeNull()
    rule = createLoudRule()
    for (let second = 0; second < 200; second++) rule.hear(sound.steady(-65))
    rule.forgetRecent()
    between(loudAfter(60, () => sound.steady(-30)), 30, 42)
  })

  it('takes only a pitch a baby cries at for crying', () => {
    for (const [pitch, cries] of [[100, false], [150, false], [200, false], [300, true], [450, true], [700, true], [950, false]] as const) {
      const tone = Float32Array.from({ length: 800 }, (_, index) => Math.sin(2 * Math.PI * pitch * index / 8000) * 0.3)
      expect(isCryLike(tone, 8000), `${pitch} Hz`).toBe(cries)
    }
    const random = seeded()
    expect(isCryLike(Float32Array.from({ length: 800 }, () => random() * 0.6 - 0.3), 8000)).toBe(false)
  })

  it('survives broken samples', () => {
    const broken = new Float32Array(1600).fill(NaN)
    expect(Number.isFinite(soundMoment(broken, broken, 16_000).level)).toBe(true)
  })
})

describe('how often a parent is told', () => {
  const told = (until: number, heard: (now: number) => LoudSound | null, moves: (now: number) => boolean = () => false): Record<number, Notice> => {
    const limits = createNoticeLimits()
    const found: Record<number, Notice> = {}
    for (let now = 0; now < until; now++) {
      const notice = limits.look(heard(now), moves(now), now)
      if (notice) found[now] = notice
    }
    return found
  }
  const at = (found: Record<number, Notice>): number[] => Object.keys(found).map(Number)

  it('noise: once, and once more after five minutes', () => {
    expect(at(told(7200, now => now >= 10 ? 'noise' : null))).toEqual([10, 310])
  })
  it('crying that never stops: also every half hour', () => {
    expect(at(told(4000, now => now >= 10 ? 'crying' : null))).toEqual([10, 310, 2110, 3910])
  })
  it('crying is told whatever noise was told before', () => {
    expect(at(told(600, now => now < 400 ? 'noise' : now >= 420 ? 'crying' : null))).toEqual([0, 300, 420])
    expect(at(told(300, now => now < 10 ? 'noise' : 'crying'))).toEqual([0, 60])
  })
  it('again after five calm minutes, and not before', () => {
    expect(at(told(1000, now => now < 20 || now >= 319 ? 'noise' : null))).toEqual([0, 319, 619])
    expect(at(told(1800, now => now % 200 < 20 ? 'crying' : null))).toEqual([0, 400])
  })
  it('movement at most every half hour, and not right after a sound', () => {
    expect(at(told(7200, () => null, () => true))).toEqual([0, 1800, 3600, 5400])
    expect(told(400, now => now === 5 ? 'crying' : null, now => now >= 6)).toEqual({ 5: 'sound', 305: 'motion' })
  })
  it('movement never holds up a sound', () => {
    expect(told(100, now => now >= 10 ? 'crying' : null, () => true)).toEqual({ 0: 'motion', 10: 'sound' })
  })
  it('nothing comes in a pile, whatever happens all night', () => {
    const random = seeded(7)
    const night = told(12 * 3600, () => random() < 0.1 ? 'crying' : random() < 0.3 ? 'noise' : null, () => random() < 0.5)
    expect(at(night).length).toBeLessThanOrEqual(2 + 24 + 24)
    const times = at(night).filter(time => night[time] === 'sound')
    for (let index = 1; index < times.length; index++) expect(times[index] - times[index - 1]).toBeGreaterThanOrEqual(60)
  })
})

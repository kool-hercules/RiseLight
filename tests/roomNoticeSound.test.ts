import { beforeEach, describe, expect, it } from 'vitest'
import { createLoudRule, isCryLike, soundMoment, type LoudSound, type SoundMoment } from '../utils/roomNotice/loudRule'
import { createHearing } from '../utils/roomNotice/hearing'
import { MOST_PER_HOUR } from '../netlify/functions/_lib/notices'
import { createAllowance, forgetAllowanceForTests, MOST_NOISE } from '../utils/roomNotice/allowance'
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

  it('takes a volume that a phone turns up slowly for noise, unless it gets to know the room again once that is done', () => {
    for (const again of [false, true]) {
      const hearing = createHearing()
      let at = 0
      const second = (level: number): LoudSound | null => {
        hearing.hear(sound.steady(level), at += 1_000)
        return hearing.look(at).sound
      }
      const heard = Array.from({ length: 20 }, (_, done) => second(-65 + done * 2))
      if (again) hearing.relearn()
      for (let after = 0; after < 120; after++) heard.push(second(-25))
      expect(heard.includes('noise')).toBe(!again)
      expect(heard).not.toContain('crying')
    }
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

  /** A second with `count` of its ten moments that loud, over a background of -45. */
  const some = (count: number, level: number, cryLike: boolean): SoundMoment[] =>
    sound.steady(-45).map((quiet, at) => at < count ? { level, cryLike } : quiet)
  const known = (): void => {
    rule = createLoudRule()
    for (let second = 0; second < 20; second++) rule.hear(sound.steady(-45))
  }

  it('needs crying 8 dB above the room, and other noise 10', () => {
    for (const [level, cryLike, told] of [[-35, true, 'crying'], [-40, true, null], [-32, false, 'noise'], [-38, false, null]] as const) {
      known()
      loudAfter(60, () => some(7, level, cryLike))
      expect(rule.sound(), `${level} dB`).toBe(told)
    }
  })

  it('needs three loud moments in a second', () => {
    for (const [count, isLoud] of [[2, false], [3, true]] as const) {
      known()
      expect(loudAfter(60, () => some(count, -20, true)) !== null, `${count} moments`).toBe(isLoud)
    }
  })

  it('gets to know the room for ten seconds first, also when it cries from the start', () => {
    expect(loudAfter(30, () => some(7, -20, true))).toBe(16)
  })

  it('survives broken samples', () => {
    const broken = new Float32Array(1600).fill(NaN)
    expect(Number.isFinite(soundMoment(broken, broken, 16_000).level)).toBe(true)
  })
})

describe('whether the room is heard', () => {
  /** `count` of each second's ten moments arrive. What it says at the end of each second. */
  const listen = (hearing: ReturnType<typeof createHearing>, from: number, to: number, count: number, level = -65) => {
    const said: ReturnType<ReturnType<typeof createHearing>['look']>[] = []
    for (let second = from; second < to; second++) {
      const moments = Array.from({ length: 10 }, (_, at) => at < 7 ? { level, cryLike: level > -50 } : { level: -65, cryLike: false })
      for (let at = 0; at < count; at++) hearing.hear([moments[at]], second * 1_000 + at * 100)
      said.push(hearing.look(second * 1_000 + 999))
    }
    return said
  }

  it('hears a room whose sound arrives whole, and tells of crying', () => {
    const hearing = createHearing()
    expect(listen(hearing, 0, 20, 10).at(-1)).toEqual({ hears: true, sound: null })
    expect(listen(hearing, 20, 40, 10, -20).at(-1)).toEqual({ hears: true, sound: 'crying' })
  })

  it.each([1, 5, 7])('says that it doesn’t while only %i moments a second arrive', count => {
    const hearing = createHearing()
    listen(hearing, 0, 20, 10)
    const said = listen(hearing, 20, 120, count, -20)
    expect(said.slice(5).every(({ hears, sound }) => !hears && sound === null)).toBe(true)
  })

  it('waits to hear another microphone before it says that it does', () => {
    const hearing = createHearing()
    expect(listen(hearing, 0, 20, 10).at(-1)!.hears).toBe(true)
    hearing.startOver()
    expect(hearing.look(20_000).hears).toBe(false)
    expect(listen(hearing, 20, 30, 10).at(-1)!.hears).toBe(true)
  })

  it('forgets what it just heard after ten seconds without sound, as the iPhone does, and not before', () => {
    for (const [away, sound] of [[7, 'crying'], [20, null]] as const) {
      const hearing = createHearing()
      listen(hearing, 0, 20, 10)
      expect(listen(hearing, 20, 40, 10, -20).at(-1)!.sound).toBe('crying')
      expect(listen(hearing, 40 + away, 45 + away, 10).at(-1), `${away} s`).toEqual({ hears: true, sound })
    }
  })
})

describe('how often a parent is told', () => {
  const told = (until: number, heard: (now: number) => LoudSound | null, moves: (now: number) => boolean = () => false): Record<number, Notice> => {
    let now = 0
    forgetAllowanceForTests()
    const limits = createNoticeLimits(createAllowance(() => now * 1_000, () => now * 1_000))
    const found: Record<number, Notice> = {}
    for (; now < until; now++) {
      const notice = limits.look(heard(now), moves(now), now)
      if (notice) found[now] = notice
    }
    return found
  }
  const at = (found: Record<number, Notice>): number[] => Object.keys(found).map(Number)

  it('noise: once, and once more after five minutes', () => {
    expect(at(told(7200, now => now >= 10 ? 'noise' : null))).toEqual([10, 310])
  })
  it('crying that never stops: after 5 and 10 minutes, and then every 15', () => {
    expect(at(told(4000, now => now >= 10 ? 'crying' : null))).toEqual([10, 310, 610, 1510, 2410, 3310])
  })
  it('crying that pauses for less than five minutes goes on', () => {
    expect(at(told(4200, now => now % 600 < 360 ? 'crying' : null)).map(time => time / 60)).toEqual([0, 5, 10, 25, 40, 55])
  })
  it('crying is told whatever noise was told before', () => {
    expect(at(told(600, now => now < 400 ? 'noise' : now >= 420 ? 'crying' : null))).toEqual([0, 300, 420])
    expect(at(told(300, now => now < 10 ? 'noise' : 'crying'))).toEqual([0, 60])
  })
  it('again after five calm minutes, and not before', () => {
    expect(at(told(1000, now => now < 20 || now >= 319 ? 'noise' : null))).toEqual([0, 319, 619])
    expect(at(told(1800, now => now % 200 < 20 ? 'crying' : null))).toEqual([0, 400, 800])
  })
  it('movement at most every half hour, and not right after a sound', () => {
    expect(at(told(7200, () => null, () => true))).toEqual([0, 1800, 3600, 5400])
    expect(told(400, now => now === 5 ? 'crying' : null, now => now >= 6)).toEqual({ 5: 'sound', 305: 'motion' })
  })
  it('movement never holds up a sound', () => {
    expect(told(100, now => now >= 10 ? 'crying' : null, () => true)).toEqual({ 0: 'motion', 10: 'sound' })
  })
  it('other noise that comes and goes: three times within an hour, so that crying is still told', () => {
    // A new one every six minutes, and crying after 40.
    const found = told(7200, now => now >= 2400 && now < 2420 ? 'crying' : now % 360 < 20 ? 'noise' : null)
    expect(at(found)).toEqual([0, 360, 720, 2400, 3960, 4320, 4680, 7200].filter(time => time < 7200))
  })
  it('crying that starts anew is told at once, however often within an hour', () => {
    expect(at(told(3600, now => now % 400 < 20 ? 'crying' : null))).toEqual([0, 400, 800, 1200, 1600, 2000, 2400, 2800, 3200])
    // Also after every alert that other noise may have.
    expect(at(told(3600, now => now >= 3000 && now < 3020 ? 'crying' : now < 2500 && now % 400 < 20 ? 'noise' : null))).toEqual([0, 400, 800, 3000])
  })
  it('never more than our server passes on, whatever the room does', () => {
    // The most there can be: told, reminded, calm for five minutes, and again.
    const most = at(told(7200, now => now % 600 < 301 ? 'crying' : null))
    for (const from of most) expect(most.filter(time => time >= from && time <= from + 3600).length + MOST_NOISE).toBeLessThanOrEqual(MOST_PER_HOUR.sound)
  })
  it('a parent’s short look doesn’t start crying’s five minutes again, nor does a reload', () => {
    let now = 0
    forgetAllowanceForTests()
    const make = () => createNoticeLimits(createAllowance(() => now * 1_000, () => now * 1_000))
    for (const again of ['look', 'reload']) {
      now += 7200
      const from = now
      let limits = make()
      const found: number[] = []
      for (; now < from + 1200; now++) {
        if (limits.look('crying', false, now)) found.push(now - from)
        if ((now - from) % 100 !== 50) continue
        if (again === 'look') limits.startAfresh()
        else limits = make()
      }
      expect(found, again).toEqual([0, 300, 600, 900])
    }
  })
  /** What is told while the first `fails` reach nobody, in minutes. */
  const reaching = (sound: LoudSound, fails: number, until: number): number[] => {
    let now = 0
    forgetAllowanceForTests()
    const limits = createNoticeLimits(createAllowance(() => now * 1_000, () => now * 1_000))
    const found: number[] = []
    for (; now < until * 60; now++) {
      if (!limits.look(sound, false, now)) continue
      found.push(now / 60)
      if (found.length <= fails) limits.untold()
    }
    return found
  }
  it('tries again after a minute when nobody could be told, three times, and then as if they had been', () => {
    expect(reaching('crying', 1, 32)).toEqual([0, 1, 6, 11, 26])
    expect(reaching('crying', 3, 20)).toEqual([0, 1, 2, 3, 8, 13])
    expect(reaching('crying', Infinity, 45)).toEqual([0, 1, 2, 3, 8, 13, 28, 43])
    expect(reaching('noise', 1, 60)).toEqual([0, 1, 6])
    expect(reaching('noise', Infinity, 60)).toEqual([0, 1, 2, 3, 8])
  })
  it('tries as often again for a later one', () => {
    let now = 0
    forgetAllowanceForTests()
    const limits = createNoticeLimits(createAllowance(() => now * 1_000, () => now * 1_000))
    const found: number[] = []
    for (; now < 1200; now++) {
      if (!limits.look('crying', false, now)) continue
      found.push(now / 60)
      if (![3, 8].includes(now / 60)) limits.untold()
    }
    expect(found).toEqual([0, 1, 2, 3, 8, 13, 14, 15, 16])
  })
  it.each([['as soon as the internet is back, where that kept it from our server', true, 20, [0, 1, 2, 3, 8, 13, 20, 35]], ['no sooner where our server answered', false, 20, [0, 1, 2, 3, 8, 13, 28, 43]], ['only what still goes on', true, 50, [0, 1, 2, 3, 8, 13, 28, 43]]])('tries again %s', (_what, noAnswer, back, expected) => {
    let now = 0
    forgetAllowanceForTests()
    const limits = createNoticeLimits(createAllowance(() => now * 1_000, () => now * 1_000))
    const found: number[] = []
    for (; now < 50 * 60; now++) {
      if (now === back * 60) limits.backOnline()
      if (!limits.look(back === 50 && now >= 45 * 60 ? null : 'crying', false, now)) continue
      found.push(now / 60)
      if (now < back * 60) limits.untold(noAnswer)
    }
    expect(found).toEqual(expected)
  })
  it.each([['ends without an answer', true, 13, [0, 1, 2, 3, 8, 13, 14, 15, 16, 17, 32]], ['ends with our server’s no', false, 13, [0, 1, 2, 3, 8, 13, 28, 43]], ['is the first, and ends with our server’s no', false, 0, [0, 1, 2, 3, 8, 13, 28, 43]]])('doesn’t miss that the internet came back while a try was still going on, if that %s', (_what, noAnswer, during, expected) => {
    let now = 0
    forgetAllowanceForTests()
    const limits = createNoticeLimits(createAllowance(() => now * 1_000, () => now * 1_000))
    const found: number[] = []
    for (; now < 45 * 60; now++) {
      if (limits.look('crying', false, now)) found.push(now / 60)
      // Each try takes 30 seconds, and only during the one from that minute does it come back.
      if (now === during * 60 + 28) limits.backOnline()
      if (now === found.at(-1)! * 60 + 30) limits.untold(noAnswer)
    }
    expect(found).toEqual(expected)
  })
  it('doesn’t try again for a parent who has looked meanwhile', () => {
    let now = 0
    forgetAllowanceForTests()
    const limits = createNoticeLimits(createAllowance(() => now * 1_000, () => now * 1_000))
    expect(limits.look('crying', false, now)).toBe('sound')
    limits.startAfresh()
    limits.untold()
    for (now = 1; now < 300; now++) expect(limits.look('crying', false, now)).toBeNull()
    expect(limits.look('crying', false, now)).toBe('sound')
  })
  it('noise never takes the place of crying, also where the crying came first', () => {
    const found = told(3600, now => now < 20 || (now >= 400 && now < 420) ? 'crying' : now >= 3000 && now < 3020 ? 'crying' : now >= 800 && now % 400 < 20 ? 'noise' : null)
    expect(at(found)).toEqual([0, 400, 800, 1200, 1600, 3000])
  })
  it('nothing comes in a pile, whatever happens all night', () => {
    const random = seeded(7)
    const night = told(12 * 3600, () => random() < 0.1 ? 'crying' : random() < 0.3 ? 'noise' : null, () => random() < 0.5)
    expect(at(night).length).toBeLessThanOrEqual(3 + 48 + 24)
    const times = at(night).filter(time => night[time] === 'sound')
    for (let index = 1; index < times.length; index++) expect(times[index] - times[index - 1]).toBeGreaterThanOrEqual(60)
  })
})

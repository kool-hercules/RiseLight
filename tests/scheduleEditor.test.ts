import { describe, expect, it } from 'vitest'
import {
  changedNights, changedPaths, convertSchedule, copyNight, draftOf, impactLine, savedEffect, lengthProblem, nightPair, nightsOf,
  setNightTime, timeProblem, tonightOf
} from '../utils/scheduleEditor'
import { createDefaultSettings, detectSchedulePreset } from '../utils/settings'
import type { Override } from '../utils/routine'
import type { Settings } from '../types'

const defaults = () => draftOf(createDefaultSettings())
const withDraft = (edit: (draft: ReturnType<typeof defaults>) => void, base = createDefaultSettings()): Settings => {
  const draft = draftOf(base)
  edit(draft)
  return { ...base, ...draft }
}
/** Which values differ from a fresh week. */
const changes = (draft: ReturnType<typeof defaults>) => changedPaths(defaults(), draft).sort()

describe('a night is its evening and the next morning', () => {
  it.each([
    ['Friday', 5, ['schedule.5.bedtime', 'schedule.6.okayTime']],
    ['Sunday', 0, ['schedule.0.bedtime', 'schedule.1.okayTime']],
    ['Saturday', 6, ['schedule.0.okayTime', 'schedule.6.bedtime']]
  ])('%s night writes its bedtime and the next day’s get-up time', (_, day, paths) => {
    const draft = defaults()
    const nights = nightsOf('custom', 'weekday', day as number)
    setNightTime(draft, nights, 'bedtime', '20:00')
    setNightTime(draft, nights, 'okayTime', '07:30')
    expect(changes(draft)).toEqual(paths)
    expect(nightPair(draft.schedule, day as number)).toEqual({ bedtime: '20:00', okayTime: '07:30' })
  })

  it('keeps the weekend as Friday and Saturday evenings, Saturday and Sunday mornings', () => {
    const draft = defaults()
    setNightTime(draft, nightsOf('split', 'weekend', 0), 'bedtime', '21:00')
    setNightTime(draft, nightsOf('split', 'weekend', 0), 'okayTime', '08:00')
    expect(changes(draft)).toEqual(['schedule.0.okayTime', 'schedule.5.bedtime', 'schedule.6.bedtime', 'schedule.6.okayTime'])
    expect(detectSchedulePreset(draft.schedule)).toBe('split')
  })

  it('copies only the two times, onto each chosen night and its next morning', () => {
    const draft = defaults()
    setNightTime(draft, [5], 'bedtime', '20:15')
    setNightTime(draft, [5], 'okayTime', '08:15')
    copyNight(draft, 5, [1, 2])
    expect(changes(draft)).toEqual([
      'schedule.1.bedtime', 'schedule.2.bedtime', 'schedule.2.okayTime', 'schedule.3.okayTime', 'schedule.5.bedtime', 'schedule.6.okayTime'
    ])
  })

  it('converts by the old rules, and says which nights that changes', () => {
    const draft = defaults()
    setNightTime(draft, [5], 'bedtime', '20:15')
    expect(convertSchedule(draft.schedule, 'custom')).toBe(draft.schedule)
    const same = convertSchedule(draft.schedule, 'same')
    expect(changedNights(draft.schedule, same)).toEqual([{ night: 5, from: { bedtime: '20:15', okayTime: '07:00' }, to: { bedtime: '19:30', okayTime: '07:00' } }])
    // Weekends follow Saturday's row, as before.
    expect(convertSchedule(draft.schedule, 'split')[5].bedtime).toBe('19:30')
  })
})

describe('typed values', () => {
  it.each([['bedtime', '15:00', true], ['bedtime', '23:59', true], ['bedtime', '14:59', false], ['bedtime', '00:00', false],
    ['okayTime', '04:00', true], ['okayTime', '13:00', true], ['okayTime', '03:59', false], ['okayTime', '13:01', false]] as const)('%s %s', (field, text, ok) => {
    expect(timeProblem(field, text) === null).toBe(ok)
  })
  it('says what is wrong', () => {
    expect(timeProblem('bedtime', '00:00')).toBe('Choose a bedtime from 3:00 PM to 11:59 PM.')
    expect(timeProblem('okayTime', '13:01')).toBe('Choose a time from 4:00 AM to 1:00 PM.')
    expect(timeProblem('okayTime', '')).toBe('Enter a time.')
    expect(lengthProblem('')).toBe('Enter a length.')
    for (const text of ['0', '61', '12.5', 'x']) expect(lengthProblem(text)).toBe('Choose 1 to 60 minutes.')
    expect(lengthProblem('1')).toBeNull()
    expect(lengthProblem('60')).toBeNull()
  })
})

// Friday 1 January 2027, 9 PM.
const FRIDAY = new Date(2027, 0, 1, 21)
const line = (edit: (draft: ReturnType<typeof defaults>) => void, { now = FRIDAY, base = createDefaultSettings(), override = null as Override | null } = {}) =>
  impactLine({ now, saved: base, next: withDraft(edit, base), override }).replace(/\u202f/g, ' ')

describe('what happens tonight', () => {
  it.each([
    ['nothing changed', () => {}, 'Tonight: Stay in bed now. Okay to get up! at 7:00 AM.'],
    ['a later get-up', (d: any) => setNightTime(d, [5], 'okayTime', '07:30'), 'Applies tonight when you save. Stay in bed now. Okay to get up! at 7:30 AM.'],
    ['a later bedtime on Fridays', (d: any) => setNightTime(d, [5], 'bedtime', '20:00'), 'Tonight stays the same. This applies from next Friday night.'],
    ['a later bedtime every night', (d: any) => setNightTime(d, nightsOf('same', 'weekday', 0), 'bedtime', '20:00'), 'Tonight stays the same. This applies from tomorrow night.'],
    ['bedtime after now', (d: any) => setNightTime(d, [5], 'bedtime', '21:15'), 'Applies tonight when you save. Story time will show now. Stay in bed at 9:15 PM.'],
    ['bedtime well after now', (d: any) => setNightTime(d, [5], 'bedtime', '22:00'), 'Applies tonight when you save. The light will turn off now. Story time starts at 9:40 PM.'],
    ['weekdays only', (d: any) => setNightTime(d, nightsOf('split', 'weekday', 0), 'bedtime', '20:00'), 'Tonight stays the same. This applies from Sunday night.'],
    ['a length', (d: any) => { d.wakeDuration = 10 }, 'Length changes apply every night, including tonight. Stay in bed now. Okay to get up! at 7:00 AM.'],
    ['automatic off', (d: any) => { d.autoSchedule = false }, 'Applies now when you save. The light will turn off.']
  ])('%s', (_, edit, expected) => {
    expect(line(edit as never)).toBe(expected)
  })

  it('says how to start where nothing runs by itself', () => {
    expect(line(() => {}, { base: { ...createDefaultSettings(), autoSchedule: false } })).toBe('Automatic nights are off. Tap Start now to use these morning times.')
  })

  it('describes a manual start, a nap and Off for now, and never promises to end them', () => {
    const start = new Date(2027, 0, 1, 20).getTime()
    expect(line(() => {}, { override: { kind: 'on', start } })).toBe('Started manually. Okay to get up! at 7:00 AM.')
    expect(line(d => setNightTime(d, [5], 'okayTime', '07:30'), { override: { kind: 'on', start } }))
      .toBe('Started manually. Okay to get up! at 7:00 AM. Saving changes that time to 7:30 AM.')
    const off: Override = { kind: 'off', start, fromPhase: 'night' }
    expect(line(() => {}, { override: off })).toBe('Off for now. Almost time resumes at 6:30 AM.')
    expect(line(d => setNightTime(d, [5], 'bedtime', '20:00'), { override: off })).toBe('Off for now. Almost time resumes at 6:30 AM. Tonight stays the same. This applies from next Friday night.')
    const noon = new Date(2027, 0, 1, 12)
    expect(line(() => {}, { now: noon, override: { kind: 'nap', start: noon.getTime(), minutes: 60 } })).toBe('A nap is running. Almost time at 12:55 PM.')
  })

  it('after midnight is still the evening before', () => {
    const now = new Date(2027, 0, 2, 1)
    expect(tonightOf(now, createDefaultSettings()).getDay()).toBe(5)
    expect(line(d => setNightTime(d, [5], 'okayTime', '07:30'), { now })).toBe('Applies tonight when you save. Stay in bed now. Okay to get up! at 7:30 AM.')
  })

  it('takes the stage a shorter hold leaves', () => {
    const now = new Date(2027, 0, 2, 7, 45)
    expect(line(d => { d.awakeHoldMinutes = 30 }, { now })).toMatch(/including tonight\. The light will turn off now\. Story time starts at 7:10 PM\.$/)
  })
})

describe('what saving changes', () => {
  const effect = (edit: (draft: ReturnType<typeof defaults>) => void, now = FRIDAY, base = createDefaultSettings()) =>
    savedEffect({ now, saved: base, next: withDraft(edit, base), override: null })

  it('is tonight only when the light does something else before the night is over', () => {
    expect(effect(d => setNightTime(d, [5], 'okayTime', '07:30'))).toBe('tonight')
    // Story time and bedtime have passed, and it is Stay in bed either way.
    expect(effect(d => setNightTime(d, [5], 'bedtime', '20:00'))).toBe('later')
    expect(effect(d => setNightTime(d, [2], 'bedtime', '20:00'))).toBe('later')
    expect(effect(d => { d.autoSchedule = false })).toBe('off')
    expect(effect(d => setNightTime(d, [5], 'bedtime', '20:00'), FRIDAY, { ...createDefaultSettings(), autoSchedule: false })).toBe('off')
  })

  it('says a length change turns the light off, or shows another stage, at once', () => {
    expect(line(d => { setNightTime(d, [5], 'bedtime', '23:00'); d.awakeHoldMinutes = 120 }))
      .toBe('Length changes apply every night, including tonight. The light will turn off now. Story time starts at 10:40 PM.')
    expect(line(d => { d.wakeDuration = 60 }, { now: new Date(2027, 0, 2, 6, 15) }))
      .toBe('Length changes apply every night, including tonight. Almost time will show now. Okay to get up! at 7:00 AM.')
  })

  it('does not call the get-up light on once saving moves it later, after Start now', () => {
    const override: Override = { kind: 'on', start: new Date(2027, 0, 1, 20).getTime() }
    expect(line(d => setNightTime(d, [5], 'okayTime', '08:00'), { override, now: new Date(2027, 0, 2, 7, 10) }))
      .toBe('Applies now when you save. Stay in bed will show now. Okay to get up! at 8:00 AM.')
  })
})

describe('where tonight ends', () => {
  const now = new Date(2027, 0, 1, 21)
  const earlySaturday = (draft: ReturnType<typeof defaults>) => setNightTime(draft, [6], 'bedtime', '18:00')

  it('leaves out tomorrow evening, however early its Story time', () => {
    const saved = createDefaultSettings()
    expect(savedEffect({ now, saved, next: withDraft(earlySaturday, saved), override: null })).toBe('later')
    expect(line(earlySaturday, { now })).toBe('Tonight stays the same. This applies from tomorrow night.')
  })

  it('names the night a change is first seen', () => {
    expect(line(d => setNightTime(d, [0], 'okayTime', '08:00'), { now })).toBe('Tonight stays the same. This applies from Sunday night.')
    // At 1 AM on Saturday, the next night is Saturday's: not "tomorrow".
    expect(line(d => setNightTime(d, [6], 'bedtime', '20:00'), { now: new Date(2027, 0, 2, 1) })).toBe('Tonight stays the same. This applies from Saturday night.')
  })

  it('says tomorrow after midnight only of the night that is', () => {
    const now = new Date(2027, 0, 2, 1)
    // Friday night is still on: "tomorrow" would be heard as Saturday.
    expect(line(d => setNightTime(d, [0], 'bedtime', '20:00'), { now })).toBe('Tonight stays the same. This applies from Sunday night.')
  })

  it('says next of a night that is a week away, also past midnight', () => {
    expect(line(d => setNightTime(d, [5], 'bedtime', '20:00'), { now })).toBe('Tonight stays the same. This applies from next Friday night.')
    expect(line(d => setNightTime(d, [5], 'bedtime', '20:00'), { now: new Date(2027, 0, 2, 1) })).toBe('Tonight stays the same. This applies from next Friday night.')
  })

  it('prints no get-up time during a nap that runs into the evening', () => {
    const start = new Date(2027, 0, 1, 16, 30)
    const said = line(d => setNightTime(d, [5], 'bedtime', '17:45'), { now: new Date(2027, 0, 1, 17, 27), override: { kind: 'nap', start: start.getTime(), minutes: 60 } })
    expect(said).toContain('Stay in bed')
    expect(said).not.toContain('Okay to get up!')
  })
})

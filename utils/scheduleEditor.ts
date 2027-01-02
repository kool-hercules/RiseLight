import type { DaySchedule, Settings } from '../types'
import { MODE_PRESENTATION } from './modes'
import { resolvePhase, upcomingNight, type Override, type ResolvedPhase } from './routine'
import { buildSameSchedule, buildSplitSchedule, isValidBedtime, isValidOkayTime, scheduleTimeError, splitScheduleParts, type SchedulePreset } from './settings'
import { formatClockTime } from './time'

// What the schedule screen needs to know about a week, beside the routine engine.
// A night is named after its evening, Date.getDay(): night d is schedule[d].bedtime
// and the next day's okayTime.

/** All the schedule screen changes. Saved as one, and nothing before that. */
export interface Draft {
  schedule: DaySchedule[]
  windDownMinutes: number
  wakeDuration: number
  awakeHoldMinutes: number
  autoSchedule: boolean
}
export type DraftPath = 'autoSchedule' | 'windDownMinutes' | 'wakeDuration' | 'awakeHoldMinutes' | `schedule.${number}.${keyof DaySchedule}`
export type Group = 'weekday' | 'weekend'

export const morningAfter = (evening: number): number => (evening + 1) % 7

export const ALL_NIGHTS = [0, 1, 2, 3, 4, 5, 6]
export const GROUP_NIGHTS: { [group in Group]: number[] } = { weekday: [0, 1, 2, 3, 4], weekend: [5, 6] }
/** Monday first, the way parents think about a week. */
export const WEEK = [1, 2, 3, 4, 5, 6, 0]
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export const groupOf = (evening: number): Group => GROUP_NIGHTS.weekend.includes(evening) ? 'weekend' : 'weekday'

export function nightsOf(preset: SchedulePreset, group: Group, day: number): number[] {
  return preset === 'same' ? ALL_NIGHTS : preset === 'split' ? GROUP_NIGHTS[group] : [day]
}

export const draftOf = (settings: Settings): Draft => ({
  schedule: settings.schedule.map(({ okayTime, bedtime }) => ({ okayTime, bedtime })),
  windDownMinutes: settings.windDownMinutes,
  wakeDuration: settings.wakeDuration,
  awakeHoldMinutes: settings.awakeHoldMinutes,
  autoSchedule: settings.autoSchedule
})

export const DRAFT_PATHS: DraftPath[] = [
  'autoSchedule', 'windDownMinutes', 'wakeDuration', 'awakeHoldMinutes',
  ...ALL_NIGHTS.flatMap(day => [`schedule.${day}.bedtime`, `schedule.${day}.okayTime`] as DraftPath[])
]

export const dayPath = (path: DraftPath): { day: number; field: keyof DaySchedule } | null => {
  const [root, day, field] = path.split('.')
  return root === 'schedule' ? { day: Number(day), field: field as keyof DaySchedule } : null
}

export const valueAt = (draft: Draft, path: DraftPath): string | number | boolean => {
  const at = dayPath(path)
  return at ? draft.schedule[at.day][at.field] : draft[path as Exclude<DraftPath, `schedule.${string}`>]
}

export const setAt = (draft: Draft, path: DraftPath, value: string | number | boolean): void => {
  const at = dayPath(path)
  if (at) draft.schedule[at.day][at.field] = value as string
  else (draft as unknown as Record<string, unknown>)[path] = value
}

export const changedPaths = (from: Draft, to: Draft): DraftPath[] => DRAFT_PATHS.filter(path => valueAt(from, path) !== valueAt(to, path))

/** One time for these nights: bedtime on their evenings, okay to get up on the mornings after. */
export const setNightTime = (draft: Draft, nights: readonly number[], field: keyof DaySchedule, time: string): void => {
  for (const night of nights) draft.schedule[field === 'bedtime' ? night : morningAfter(night)][field] = time
}

export const nightPair = (schedule: readonly DaySchedule[], night: number): DaySchedule =>
  ({ bedtime: schedule[night].bedtime, okayTime: schedule[morningAfter(night)].okayTime })

/** The week as a pick of pattern leaves it. Custom changes nothing. */
export const convertSchedule = (schedule: DaySchedule[], preset: SchedulePreset): DaySchedule[] => {
  const { weekday, weekend } = splitScheduleParts(schedule)
  if (preset === 'same') return buildSameSchedule(weekday)
  return preset === 'split' ? buildSplitSchedule(weekday, weekend) : schedule
}

export const changedNights = (from: readonly DaySchedule[], to: readonly DaySchedule[]) => WEEK
  .map(night => ({ night, from: nightPair(from, night), to: nightPair(to, night) }))
  .filter(({ from, to }) => from.bedtime !== to.bedtime || from.okayTime !== to.okayTime)

export const copyNight = (draft: Draft, source: number, targets: readonly number[]): void => {
  const { bedtime, okayTime } = nightPair(draft.schedule, source)
  setNightTime(draft, targets, 'bedtime', bedtime)
  setNightTime(draft, targets, 'okayTime', okayTime)
}

/** A typed time's problem in this screen's words; the settings' own validator decides. */
export const timeProblem = (field: keyof DaySchedule, text: string): string | null => {
  if (!text) return 'Enter a time.'
  if (scheduleTimeError(field, text) === null) return null
  return field === 'bedtime' ? 'Choose a bedtime from 3:00 PM to 11:59 PM.' : 'Choose a time from 4:00 AM to 1:00 PM.'
}
export const isValidTime = (field: keyof DaySchedule, text: string): boolean => (field === 'bedtime' ? isValidBedtime : isValidOkayTime)(text)

/** Why Save can't be used, naming what to look at. */
export const checkLine = (fields: readonly string[]): string => fields.length ? `Check ${fields.join(' and ')} to save.` : ''
export const FIELD_NAMES = { bedtime: 'Bedtime', okayTime: 'the Okay to get up! time', wake: 'the Almost time length' }

/** Whole minutes: the settings are stored with the fraction rounded away. */
export const lengthProblem = (text: string): string | null => {
  if (!text) return 'Enter a length.'
  const minutes = Number(text)
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= 60 ? null : 'Choose 1 to 60 minutes.'
}

export const minutesLabel = (minutes: number): string =>
  minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} hour${minutes > 60 ? 's' : ''}` : `${minutes} min`

/** A time on a calendar day, as the routine builds it. */
export const atTime = (day: Date, time: string, minutesBefore = 0): Date => {
  const [hours, minutes] = time.split(':').map(Number)
  const at = new Date(day.getFullYear(), day.getMonth(), day.getDate())
  at.setHours(hours, minutes, 0, 0)
  return new Date(at.getTime() - minutesBefore * 60_000)
}
export const nextDay = (day: Date, days = 1): Date => new Date(day.getFullYear(), day.getMonth(), day.getDate() + days)

/** The evening of the night running now, or the next one. */
export const tonightOf = (now: Date, settings: Settings): Date => {
  const { bedtime } = upcomingNight(now, settings)
  return new Date(bedtime.getFullYear(), bedtime.getMonth(), bedtime.getDate())
}

const label = (phase: ResolvedPhase): string => phase.state === 'inactive' ? '' : MODE_PRESENTATION[phase.state].label
const clock = (at: number): string => formatClockTime(new Date(at))

/** Nothing where no get-up time is coming, as in a nap that runs into the evening. */
const getUpAt = (phase: ResolvedPhase): string => phase.okayAt === null ? '' : ` Okay to get up! at ${clock(phase.okayAt)}.`

/** The first night after tonight that a change is seen. */
export interface FirstNight { tonight: Date; first: Date }

export const firstNight = (now: Date, saved: Settings, next: Settings, changed: readonly DraftPath[]): FirstNight | null => {
  const tonight = tonightOf(now, saved)
  // A length is every night's; a time only its own night's.
  const everyNight = changed.some(path => dayPath(path) === null)
  const nights = changedNights(saved.schedule, next.schedule).map(item => item.night)
  const first = [1, 2, 3, 4, 5, 6, 7].map(days => nextDay(tonight, days)).find(date => everyNight || nights.includes(date.getDay()))
  return first ? { tonight, first } : null
}

/** Names that night as seen from now. */
export const appliesFrom = (now: Date, { tonight, first }: FirstNight): string => {
  // After midnight tonight is still yesterday's, and "tomorrow" would name the night after.
  const tomorrow = tonight.getTime() === nextDay(now, 0).getTime() && first.getTime() === nextDay(now).getTime()
  // The same weekday as tonight is the one a week away.
  const name = first.getDay() === tonight.getDay() ? `next ${DAY_NAMES[first.getDay()]}` : DAY_NAMES[first.getDay()]
  return `This applies from ${tomorrow ? 'tomorrow' : name} night.`
}

/** Saving leaves tonight as it is: says from which night the change is seen. */
const staysTheSame = (now: Date, saved: Settings, next: Settings, changed: readonly DraftPath[]): string => {
  const night = firstNight(now, saved, next, changed)
  return night ? `Tonight stays the same. ${appliesFrom(now, night)}` : 'Tonight stays the same.'
}

/** The stage on now and what comes next. */
const stageNow = (phase: ResolvedPhase, settings: Settings): string => {
  if (phase.state === 'inactive') {
    return phase.phaseEnd === null ? 'The light is off.' : `${settings.windDownMinutes > 0 ? 'Story time' : 'Stay in bed'} starts at ${clock(phase.phaseEnd)}.`
  }
  if (phase.state === 'bedtime') return `Story time now. Stay in bed at ${clock(phase.phaseEnd!)}.`
  if (phase.state === 'awake') return 'Okay to get up! now.'
  return `${label(phase)} now.${getUpAt(phase)}`
}

/** The time an override is waiting for. */
const overrideTime = (phase: ResolvedPhase): number =>
  phase.override!.kind === 'off' ? phase.overrideEnd!
    : phase.override!.kind === 'on' ? (phase.state === 'awake' ? phase.phaseEnd! : phase.okayAt!)
      : phase.phaseEnd!

const overrideNow = (now: Date, phase: ResolvedPhase, settings: Settings): string => {
  const kind = phase.override!.kind
  if (kind === 'off') {
    const resumed = resolvePhase(new Date(phase.overrideEnd!), settings, null)
    if (resumed.state !== 'inactive') return `Off for now. ${label(resumed)} resumes at ${clock(phase.overrideEnd!)}.`
    return `Off for now. ${resumed.phaseEnd === null ? 'The light stays off.' : stageNow(resumed, settings)}`
  }
  if (kind === 'on') {
    return phase.state === 'awake' ? 'Started manually. Okay to get up! now.' : `Started manually. Okay to get up! at ${clock(phase.okayAt!)}.`
  }
  const next = resolvePhase(new Date(phase.phaseEnd!), settings, phase.override)
  return `A nap is running. ${next.state === 'inactive' ? 'The light turns off' : label(next)} at ${clock(phase.phaseEnd!)}.`
}

export interface ImpactInput {
  now: Date
  saved: Settings
  /** The saved settings with the draft on top. */
  next: Settings
  override: Override | null
}

/** What saving changes: nothing runs by itself, something before this night is over, or only later. */
export const savedEffect = ({ now, saved, next, override }: ImpactInput): 'off' | 'tonight' | 'later' => {
  if (!next.autoSchedule) return 'off'
  // This night is over when the next evening's Story time starts, by either
  // plan, or at 6 PM, when every morning and its hold are.
  const evening = nextDay(tonightOf(now, saved))
  const storyStart = (settings: Settings) => atTime(evening, settings.schedule[evening.getDay()].bedtime, settings.windDownMinutes).getTime()
  const end = Math.min(atTime(evening, '18:00').getTime(), storyStart(saved), storyStart(next))
  for (let at = now.getTime(); at < end; at += 60_000) {
    const when = new Date(at)
    if (resolvePhase(when, saved, override).state !== resolvePhase(when, next, override).state) return 'tonight'
  }
  return 'later'
}

/** What happens to the real night, now and if the draft is saved. */
export const impactLine = ({ now, saved, next, override }: ImpactInput): string => {
  const before = resolvePhase(now, saved, override)
  const after = resolvePhase(now, next, override)
  const changed = changedPaths(draftOf(saved), draftOf(next))
  const auto = next.autoSchedule
  /** What shows at once when this is saved. */
  const onSaving = (): string => {
    if (after.state === 'inactive') {
      return before.state === 'inactive' ? stageNow(after, next) : `The light will turn off now. ${stageNow(after, next)}`
    }
    if (after.state === before.state) return stageNow(after, next)
    const then = after.state === 'bedtime' ? ` Stay in bed at ${clock(after.phaseEnd!)}.`
      : after.state === 'awake' ? '' : getUpAt(after)
    return `${label(after)} will show now.${then}`
  }

  if (auto && changed.length && savedEffect({ now, saved, next, override }) === 'later') {
    const same = staysTheSame(now, saved, next, changed)
    return before.override ? `${overrideNow(now, before, saved)} ${same}` : same
  }

  if (before.override) {
    if (!changed.length) return overrideNow(now, before, saved)
    if (!after.override || after.state !== before.state) return `Applies now when you save. ${onSaving()}`
    const line = overrideNow(now, before, saved)
    if (overrideTime(after) !== overrideTime(before)) return `${line} Saving changes that time to ${clock(overrideTime(after))}.`
    return before.override.kind === 'off' && after.state === 'inactive' ? `${line} The light stays off for now.` : line
  }
  if (saved.autoSchedule && !auto) {
    return after.state === 'inactive' && before.state !== 'inactive' ? 'Applies now when you save. The light will turn off.' : `Applies now when you save. ${stageNow(after, next)}`
  }
  if (!auto) return 'Automatic nights are off. Tap Start now to use these morning times.'
  if (!changed.length) return `Tonight: ${stageNow(before, saved)}`
  if (!saved.autoSchedule) return `Applies now when you save. ${stageNow(after, next)}`

  if (changed.some(path => path === 'windDownMinutes' || path === 'wakeDuration' || path === 'awakeHoldMinutes')) {
    return `Length changes apply every night, including tonight. ${onSaving()}`
  }

  const tonight = tonightOf(now, saved)
  const was = nightPair(saved.schedule, tonight.getDay())
  const is = nightPair(next.schedule, tonight.getDay())
  const prefix = 'Applies tonight when you save.'
  const storyStart = atTime(tonight, is.bedtime, next.windDownMinutes)
  if (after.state === 'night' && was.bedtime !== is.bedtime && next.windDownMinutes > 0 && storyStart <= now) {
    return `${prefix} Stay in bed now. Story time has already passed.`
  }
  return `${prefix} ${onSaving()}`
}

import type { LightMode, Settings } from '../types'
import { MODE_ORDER, MODE_PRESENTATION } from './modes'
import { formatClockTime } from './time'

export interface Stage {
  key: LightMode
  label: string
  /** What the child may do, in one line. */
  line: string
  time: string
}

/** The night the plan runs next, with when each part begins. */
export interface Night { windStart: Date; bedtime: Date; wakeAt: Date; okayAt: Date }

export const stagesOf = (night: Night, settings: Pick<Settings, 'autoSchedule' | 'windDownMinutes'>): Stage[] => {
  const times: Record<LightMode, string> = {
    bedtime: settings.autoSchedule && settings.windDownMinutes > 0 ? formatClockTime(night.windStart) : 'Skipped',
    night: settings.autoSchedule ? formatClockTime(night.bedtime) : 'When you tap Start now',
    wake: formatClockTime(night.wakeAt),
    awake: formatClockTime(night.okayAt)
  }
  return MODE_ORDER.map(key => ({ key, label: MODE_PRESENTATION[key].label, line: MODE_PRESENTATION[key].line, time: times[key] }))
}

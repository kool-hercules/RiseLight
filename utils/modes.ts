import type { LightMode, LightState } from '../types'

// One source of truth for how each light state is described to a human. Kills
// the "night / wake / awake mode" jargon at every surface (main screen,
// settings, onboarding) so the copy can never drift between them.
export type ModeIconName = 'book' | 'moon' | 'sunrise' | 'sun' | 'power'

export interface ModePresentation {
  label: string // kid-friendly meaning, e.g. "Stay in bed"
  line: string // what the child may do, in a few words
  settingHelp: string // helper text shown under the control in settings
  icon: ModeIconName
}

export const MODE_ORDER: LightMode[] = ['bedtime', 'night', 'wake', 'awake']

export const MODE_PRESENTATION: Record<LightMode, ModePresentation> = {
  bedtime: {
    label: 'Story time',
    line: 'Read together.',
    settingHelp: 'Shows for the wind-down before bedtime.',
    icon: 'book'
  },
  night: {
    label: 'Stay in bed',
    line: 'Time to sleep.',
    settingHelp: 'Shows through the night until the wake-up window begins.',
    icon: 'moon'
  },
  wake: {
    label: 'Almost time',
    line: 'Rest in bed.',
    settingHelp: 'Eases in during the wake-up window, right before okay-to-get-up.',
    icon: 'sunrise'
  },
  awake: {
    label: 'Okay to get up!',
    line: 'You can get up.',
    settingHelp: 'Shows from the okay-to-get-up time you set.',
    icon: 'sun'
  }
}

// Story time and lights-out: the phases where sound plays and naps make no sense.
export const isSleepPhase = (state: LightState): boolean => state === 'bedtime' || state === 'night'

export const stateHeadline = (state: LightState): string =>
  state === 'inactive' ? 'Light is off' : MODE_PRESENTATION[state].label

export const stateIcon = (state: LightState): ModeIconName =>
  state === 'inactive' ? 'power' : MODE_PRESENTATION[state].icon

export type PhaseCopyInput = {
  state: LightState
  previewMode: LightMode | null
  overrideKind: 'on' | 'nap' | 'off' | null
  autoSchedule: boolean
  storyTimeLabel: string // when tonight's routine starts (story time, or lights out)
  bedtimeLabel: string
  okayLabel: string
  humanTimeRemaining: string
}

// The parent-facing headline and detail for the current phase. One function so
// the visible copy and the screen-reader announcement never drift.
export const describePhase = (input: PhaseCopyInput): { headline: string; detail: string } => {
  if (input.previewMode) {
    return { headline: MODE_PRESENTATION[input.previewMode].label, detail: 'Preview' }
  }

  const napping = input.overrideKind === 'nap'

  switch (input.state) {
    case 'bedtime':
      return { headline: 'Story time', detail: `Lights out at ${input.bedtimeLabel}` }
    case 'night':
      return {
        headline: napping ? 'Nap time' : 'Stay in bed',
        detail: `Okay to get up at ${input.okayLabel}`
      }
    case 'wake':
      return { headline: 'Almost time', detail: `Okay to get up ${input.humanTimeRemaining}` }
    case 'awake':
      return { headline: 'Okay to get up!', detail: napping ? 'Nap’s over!' : 'Good morning!' }
    default:
      if (input.overrideKind === 'off') {
        return { headline: 'Off for now', detail: 'The routine picks up again on its own.' }
      }
      if (!input.autoSchedule) {
        return { headline: 'Light is off', detail: 'Tap Start now at bedtime.' }
      }
      return { headline: 'Resting', detail: `Tonight starts at ${input.storyTimeLabel}` }
  }
}

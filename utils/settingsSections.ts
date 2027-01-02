import type { Settings } from '../types'
import type { FamilyDevice, MonitorConnectionState } from '../types/monitor'
import { AMBIENT_SOUNDS } from './ambient'
import { tonightOf } from './scheduleEditor'

// The settings sections, in the order the sidebar (iPad) and the root list
// (phone) show them. Family access (more nurseries, people with roles,
// invites, sign-in) adds to these sections rather than adding new ones.
export type SettingsSectionId = 'light' | 'sound' | 'nurseries' | 'people' | 'devices' | 'account'

export type SettingsIconName = 'light' | 'sound' | 'nursery' | 'people' | 'device' | 'account'

export interface SettingsSection {
  id: SettingsSectionId
  label: string
  icon: SettingsIconName
}

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  { id: 'light', label: 'Light & schedule', icon: 'light' },
  { id: 'sound', label: 'Sound', icon: 'sound' },
  { id: 'nurseries', label: 'Baby monitor', icon: 'nursery' },
  { id: 'people', label: 'People & invites', icon: 'people' },
  { id: 'devices', label: 'Devices', icon: 'device' },
  { id: 'account', label: 'Account', icon: 'account' }
]

// The section a wide (sidebar) layout shows when none has been picked yet.
export const DEFAULT_SECTION: SettingsSectionId = 'light'

/** "19:30" -> "7:30 PM". Leaves anything unparseable as it is. */
export const formatHm = (value: string): string => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value)
  if (!match) return value
  const hours = Number(match[1])
  const suffix = hours >= 12 ? 'PM' : 'AM'
  return `${hours % 12 === 0 ? 12 : hours % 12}:${match[2]} ${suffix}`
}

const MONITOR_STATE_LABEL: Record<MonitorConnectionState, string> = {
  disabled: 'off',
  connecting: 'connecting',
  connected: 'on',
  asleep: 'on',
  away: 'out of reach',
  switching: 'switching',
  reconnecting: 'reconnecting',
  offline: 'offline',
  error: 'needs attention'
}

/** Parent devices: everything in the family list except nursery devices and revoked ones. */
export const parentDevices = (devices: readonly FamilyDevice[]): FamilyDevice[] =>
  devices.filter(device => device.role !== 'monitor' && !device.revokedAt && !device.noDevice)

export interface SummaryInput {
  settings: Settings
  now: Date
  monitorState: MonitorConnectionState
  /** What the nursery says about itself, which knows more than the connection. */
  monitorTitle?: string
  devices: readonly FamilyDevice[]
  pendingCount: number
  /** A parent's phone, which manages the family with no monitor of its own. */
  isParentDevice?: boolean
  /** Signing in is set up, or this person has an account. */
  accounts?: boolean
}

const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

// One grey line per section on the phone's root list, so a parent can see the
// state of things without opening each one. Each must fit on one line.
export const sectionSummaries = (input: SummaryInput): Record<SettingsSectionId, string> => {
  const { settings, now, monitorState, devices, pendingCount, isParentDevice = false } = input
  // The night that is running, also past midnight, or else the next one.
  const today = tonightOf(now, settings).getDay()
  const tonight = settings.schedule[today]
  const tomorrow = settings.schedule[(today + 1) % 7]
  const sound = AMBIENT_SOUNDS.find(item => item.id === settings.ambientSound)
  const parents = parentDevices(devices).length

  let people: string
  if (!settings.monitorEnabled && !isParentDevice) people = 'Turn on the monitor to invite'
  else if (pendingCount > 0) people = `${plural(pendingCount, 'phone', 'phones')} waiting for approval`
  // A caregiver's phone gets no list of the others.
  else if (isParentDevice && parents === 0) people = 'Your family'
  else people = parents === 0 ? 'No parent phones yet' : plural(parents, 'parent phone', 'parent phones')

  return {
    light: settings.autoSchedule && tonight && tomorrow
      ? `Stay in bed ${formatHm(tonight.bedtime)}, up ${formatHm(tomorrow.okayTime)}`
      : 'Runs when you tap Start now',
    sound: sound ? `${sound.label}, ${settings.ambientVolume}%` : 'Off',
    nurseries: settings.monitorEnabled ? capitalized(input.monitorTitle ?? MONITOR_STATE_LABEL[monitorState]) : 'Off',
    people,
    devices: `Child lock ${settings.childLock ? 'on' : 'off'}`,
    account: input.accounts ? 'Sign-in, help and reset' : 'Help and reset'
  }
}

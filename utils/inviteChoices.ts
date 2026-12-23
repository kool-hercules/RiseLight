import type { InviteRole, MemberRole } from '../types/monitor'

// What the invite form offers, and how invites read on screen.

export const ROLE_LABEL: Record<MemberRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  caregiver: 'Caregiver',
  sitter: 'Babysitter'
}

export const ROLE_HINT: Record<InviteRole, string> = {
  caregiver: 'Can watch and listen any time.',
  sitter: 'Can watch and listen until a time you choose.',
  admin: 'Can watch, and can invite and remove caregivers and babysitters.'
}

export const INVITE_LIFETIMES = [
  { seconds: 3600, label: '1 hour' },
  { seconds: 86_400, label: '24 hours' },
  { seconds: 604_800, label: '7 days' }
] as const

export type SitterWindow = 'tonight' | 'day' | 'week' | 'custom'

/** 11 pm today, or tomorrow once it is too late in the evening for that to help. */
export const nextElevenPm = (now: Date): Date => {
  const until = new Date(now)
  until.setHours(23, 0, 0, 0)
  if (until.getTime() - now.getTime() < 30 * 60_000) until.setDate(until.getDate() + 1)
  return until
}

export const sitterWindows = (now: Date): { id: SitterWindow; label: string }[] => [
  { id: 'tonight', label: nextElevenPm(now).getDate() === now.getDate() ? 'Tonight until 11 pm' : 'Tomorrow until 11 pm' },
  { id: 'day', label: '24 hours' },
  { id: 'week', label: '7 days' },
  { id: 'custom', label: 'Pick a time' }
]

/** When the sitter's access ends; null while a custom time is missing or past. */
export const sitterAccessEnd = (choice: SitterWindow, custom: string, now: Date): Date | null => {
  if (choice === 'tonight') return nextElevenPm(now)
  if (choice === 'day' || choice === 'week') return new Date(now.getTime() + (choice === 'day' ? 1 : 7) * 86_400_000)
  // <input type="datetime-local"> is local time with no zone, which is how
  // Date reads it.
  const until = new Date(custom)
  return Number.isNaN(until.getTime()) || until <= now ? null : until
}

/** "today at 11:00 PM", "tomorrow at 9:15 AM", "Tue, Dec 29 at 9:15 AM". */
export const describeMoment = (value: string | Date, now: Date): string => {
  const at = new Date(value)
  const time = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  const day = at.toDateString() === now.toDateString()
    ? 'today'
    : at.toDateString() === tomorrow.toDateString()
      ? 'tomorrow'
      : at.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
  return `${day} at ${time}`
}

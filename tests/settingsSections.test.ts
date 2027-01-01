import { describe, expect, it } from 'vitest'
import { formatHm, parentDevices, sectionSummaries, SETTINGS_SECTIONS } from '../utils/settingsSections'
import { pairingSlotView } from '../utils/pairingSlot'
import { createDefaultSettings } from '../utils/settings'
import type { FamilyDevice } from '../types/monitor'

const device = (patch: Partial<FamilyDevice>): FamilyDevice => ({
  id: 'd', displayName: 'Phone', role: 'viewer', lastSeenAt: null, online: false, current: false, revokedAt: null, ...patch
})

describe('settings sections', () => {
  it('lists the six sections in order, ending with Account', () => {
    expect(SETTINGS_SECTIONS.map(section => section.label)).toEqual([
      'Light & schedule', 'Sound', 'Nurseries', 'People & invites', 'Devices', 'Account'
    ])
  })

  it('formats 24-hour times for the summaries', () => {
    expect(formatHm('19:30')).toBe('7:30 PM')
    expect(formatHm('07:05')).toBe('7:05 AM')
    expect(formatHm('00:15')).toBe('12:15 AM')
    expect(formatHm('12:00')).toBe('12:00 PM')
    expect(formatHm('soon')).toBe('soon')
  })

  it('counts parent phones without the nursery or revoked devices', () => {
    expect(parentDevices([
      device({ id: 'n', role: 'monitor' }),
      device({ id: 'a' }),
      device({ id: 'b', role: 'owner' }),
      device({ id: 'c', revokedAt: '2026-12-01T00:00:00Z' })
    ]).map(item => item.id)).toEqual(['a', 'b'])
  })

  it('summarises tonight, sound, monitor, people and lock', () => {
    const settings = { ...createDefaultSettings(), monitorEnabled: true, ambientSound: 'rain' as const, ambientVolume: 40, childLock: true }
    const now = new Date(2026, 11, 21, 18, 0)
    const tonight = settings.schedule[now.getDay()]
    const tomorrow = settings.schedule[(now.getDay() + 1) % 7]
    const summaries = sectionSummaries({ settings, now, monitorState: 'connected', devices: [device({ id: 'a' })], pendingCount: 0 })
    expect(summaries.light).toBe(`Bedtime ${formatHm(tonight.bedtime)}, up ${formatHm(tomorrow.okayTime)}`)
    expect(summaries.sound).toBe('Rain, 40%')
    expect(summaries.nurseries).toBe('Baby monitor: on')
    expect(summaries.people).toBe('1 parent phone')
    expect(summaries.devices).toBe('Child lock on')
    expect(summaries.account).toBe('Help and reset')

    expect(sectionSummaries({ settings, now, monitorState: 'connected', devices: [], pendingCount: 2 }).people)
      .toBe('2 phones waiting for approval')
    expect(sectionSummaries({ settings: { ...settings, monitorEnabled: false }, now, monitorState: 'disabled', devices: [], pendingCount: 0 }).people)
      .toBe('Turn on the monitor to invite')
    // A parent's phone has no monitor of its own, and still runs the family.
    const phone = { settings: { ...settings, monitorEnabled: false }, now, monitorState: 'disabled' as const, isParentDevice: true }
    expect(sectionSummaries({ ...phone, devices: [], pendingCount: 1 }).people).toBe('1 phone waiting for approval')
    expect(sectionSummaries({ ...phone, devices: [device({ id: 'a' })], pendingCount: 0 }).people).toBe('1 parent phone')
    expect(sectionSummaries({ ...phone, devices: [], pendingCount: 0 }).people).toBe('Your family')
    expect(sectionSummaries({ ...phone, devices: [], pendingCount: 0 }).account).toBe('Help and reset')
    expect(sectionSummaries({ ...phone, devices: [], pendingCount: 0, accounts: true }).account).toBe('Sign-in, help and reset')
    expect(sectionSummaries({ settings: { ...settings, autoSchedule: false, ambientSound: null }, now, monitorState: 'connected', devices: [], pendingCount: 0 }))
      .toMatchObject({ light: 'Runs when you tap Start now', sound: 'Off' })
  })
})

describe('pairing slot view', () => {
  const base = { justDecided: false, pendingCount: 0, qrLive: false, inviteExpired: false, creating: false }

  it('starts idle and shows each state', () => {
    expect(pairingSlotView(base)).toBe('idle')
    expect(pairingSlotView({ ...base, creating: true })).toBe('creating')
    expect(pairingSlotView({ ...base, qrLive: true })).toBe('qr')
    expect(pairingSlotView({ ...base, inviteExpired: true })).toBe('expired')
  })

  it('puts a waiting request ahead of a live code, and a fresh decision ahead of both', () => {
    expect(pairingSlotView({ ...base, qrLive: true, pendingCount: 1 })).toBe('request')
    expect(pairingSlotView({ ...base, qrLive: true, pendingCount: 1, justDecided: true })).toBe('done')
  })
})

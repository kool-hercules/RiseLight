// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import RoomNotices from '../components/monitor/RoomNotices.vue'
import { noticeLine, type RoomToTellOf } from '../utils/roomNotice/noticeSetting'

enableAutoUnmount(afterEach)

const room: RoomToTellOf = { id: 'a', displayName: 'Blue room', online: true, capture: 'ready', choice: 'sound' }
const both: RoomToTellOf = { ...room, choice: 'sound and movement' }
const words = (change: Partial<RoomToTellOf>, allowed = true, stale: Parameters<typeof noticeLine>[2] = false) => noticeLine({ ...room, ...change }, allowed, stale)

describe('what a phone says of alerts from a room', () => {
  it('is that they are on, and what stays on for it', () => {
    expect(noticeLine(room, true)).toEqual({ tone: 'on', text: 'Alerts are on for sound. The iPad’s mic is on.' })
    expect(noticeLine(both, true)).toEqual({ tone: 'on', text: 'Alerts are on for sound and motion. The iPad’s mic and camera are on.' })
  })

  it('is nothing while they are off here, whatever the iPad does', () => {
    for (const change of [{}, { online: false }, { capture: 'failed' as const }]) expect(words({ choice: 'off', ...change })).toBeNull()
    expect(words({ choice: 'off' }, false)).toBeNull()
  })

  it('is "Off on the iPad" where somebody turned them off there, for whatever was chosen', () => {
    expect(words({ offOnIPad: true })).toEqual({ tone: 'problem', text: 'Off on the iPad. Turn alerts on there to get them.' })
    expect(words({ offOnIPad: true, choice: 'off' })).toEqual({ tone: 'plain', text: 'Off on the iPad.' })
  })

  it.each<[string, Partial<RoomToTellOf>, boolean?, Parameters<typeof noticeLine>[2]?]>([
    ['a choice on its way', { save: 'saving' }],
    ['a choice that wasn’t saved', { save: 'failed' }],
    ['a phone without permission', {}, false],
    ['an iPad that is off', { online: false }],
    ['an iPad that couldn’t be checked', { online: null }],
    ['old news of the iPad', {}, true, true],
    ['news on its way', {}, true, 'checking'],
    ['an iPad that says nothing', { capture: null }],
    ['an iPad from before it said anything', { capture: undefined }],
    ...(['unsure', 'ask', 'blocked', 'failed'] as const).map((capture): [string, Partial<RoomToTellOf>] => [`an iPad that says ${capture}`, { capture }])
  ])('never that they are on for %s', (_what, change, allowed = true, stale = false) => {
    for (const choice of ['sound', 'sound and movement'] as const) {
      const line = words({ choice, ...change }, allowed, stale)
      expect(line?.tone).not.toBe('on')
      expect(line?.text).not.toContain('are on')
    }
  })

  it('counts a broken camera only where motion was chosen', () => {
    for (const capture of ['camera', 'camera-blocked'] as const) {
      expect(noticeLine({ ...both, capture }, true)?.text).toBe('Sound alerts only. The iPad’s camera isn’t working.')
      expect(noticeLine({ ...room, capture }, true)?.tone).toBe('on')
    }
  })
})

describe('the setting', () => {
  const open = (props: Partial<InstanceType<typeof RoomNotices>['$props']> = {}) =>
    mount(RoomNotices, { props: { rooms: [{ ...room, choice: 'off' }, { ...both, id: 'b', displayName: 'Attic' }], allowed: true, ...props } })

  it('has one choice of three for each room, and passes on which', async () => {
    const sheet = open()
    const rooms = sheet.findAll('fieldset')
    expect(rooms.map(one => one.get('legend').text())).toEqual(['Blue room', 'Attic'])
    expect(rooms.map(one => one.findAll('label').map(label => label.text()))).toEqual(Array(2).fill(['Off', 'Sound', 'Sound and motion']))
    expect(rooms.map(one => one.findAll('input').map(({ element }) => element.checked))).toEqual([[true, false, false], [false, false, true]])
    await rooms[0].findAll('input')[1].trigger('change')
    await rooms[1].findAll('input')[0].trigger('change')
    expect(sheet.emitted('choose')).toEqual([['a', 'sound'], ['b', 'off']])
  })

  it('always says that no alert doesn’t mean all is well', () => {
    expect(open().text()).toContain('No alert doesn’t mean all is well. This is a help, not a safety device.')
  })

  it('takes no other choice while one is on its way', () => {
    expect(open({ rooms: [{ ...room, save: 'saving' }] }).findAll('input').every(({ element }) => element.disabled)).toBe(true)
  })

  it('offers to allow notifications only where this phone doesn’t show them', async () => {
    expect(open().find('button').exists()).toBe(false)
    const sheet = open({ allowed: false })
    await sheet.get('button').trigger('click')
    expect(sheet.emitted('allow')).toHaveLength(1)
  })
})

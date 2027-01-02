// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import RoomNotices from '../components/monitor/RoomNotices.vue'
import { noticeLine, type PhoneToTell, type RoomToTellOf } from '../utils/roomNotice/noticeSetting'

enableAutoUnmount(afterEach)

const room: RoomToTellOf = { id: 'a', displayName: 'Blue room', online: true, capture: 'ready', choice: 'sound', notices: { hears: true, sees: null } }
const both: RoomToTellOf = { ...room, choice: 'sound and movement', notices: { hears: true, sees: true } }
const words = (change: Partial<RoomToTellOf>, phone: PhoneToTell = 'ready', stale: Parameters<typeof noticeLine>[2] = false) => noticeLine({ ...room, ...change }, phone, stale)

describe('what a phone says of alerts from a room', () => {
  it('is that they are on, and what stays on for it', () => {
    expect(noticeLine(room, 'ready')).toEqual({ tone: 'on', text: 'Alerts are on for sound. The iPad’s mic is on.' })
    expect(noticeLine(both, 'ready')).toEqual({ tone: 'on', text: 'Alerts are on for sound and motion. The iPad’s mic and camera are on.' })
  })

  it('is nothing while they are off here, whatever the iPad does', () => {
    for (const change of [{}, { online: false }, { capture: 'failed' as const }]) expect(words({ choice: 'off', ...change })).toBeNull()
    expect(words({ choice: 'off' }, 'blocked')).toBeNull()
  })

  it('is "Off on the iPad" where somebody turned them off there, for whatever was chosen', () => {
    expect(words({ notices: 'off' })).toEqual({ tone: 'problem', text: 'Off on the iPad. Turn alerts on there to get them.' })
    expect(words({ notices: 'off', choice: 'off' })).toEqual({ tone: 'plain', text: 'Off on the iPad.' })
  })

  it.each<[string, Partial<RoomToTellOf>, PhoneToTell?, Parameters<typeof noticeLine>[2]?]>([
    ['a choice on its way', { save: 'saving' }],
    ['a choice that wasn’t saved', { save: 'failed' }],
    ['a phone without permission', {}, 'blocked'],
    ['a phone our server has no address of', {}, 'unknown'],
    ['an iPad whose page is too old for alerts', { notices: undefined }],
    ['an iPad that is starting', { notices: { hears: null, sees: null } }],
    ['an iPad that hears nothing', { notices: { hears: false, sees: true } }],
    ['an iPad that is off', { online: false }],
    ['an iPad that couldn’t be checked', { online: null }],
    ['old news of the iPad', {}, 'ready', true],
    ['news on its way', {}, 'ready', 'checking'],
    ['news from a while ago', {}, 'ready', 'old'],
    ['a phone that isn’t checked yet', {}, 'checking'],
    ['an iPad that waits for somebody to allow it', { notices: 'waits' }],
    ['an iPad that is on its way', { notices: undefined, capture: null, returning: true }],
    ['an iPad that says nothing', { capture: null }],
    ['an iPad from before it said anything', { capture: undefined }],
    ...(['unsure', 'ask', 'blocked', 'failed'] as const).map((capture): [string, Partial<RoomToTellOf>] => [`an iPad that says ${capture}`, { capture }])
  ])('never that they are on for %s', (_what, change, phone = 'ready', stale = false) => {
    for (const choice of ['sound', 'sound and movement'] as const) {
      const line = words({ ...both, choice, ...change }, phone, stale)
      expect(line?.tone).not.toBe('on')
      expect(line?.text).not.toContain('are on')
    }
  })

  it('counts a broken camera only where motion was chosen', () => {
    for (const change of [{ capture: 'camera' }, { capture: 'camera-blocked' }, { notices: { hears: true, sees: false } }] as const) {
      expect(noticeLine({ ...both, ...change }, 'ready')?.text).toBe('Sound alerts only. The iPad’s camera isn’t working.')
      expect(noticeLine({ ...room, ...change }, 'ready')?.tone).toBe('on')
    }
  })

  it.each<[string, Partial<RoomToTellOf>]>([
    ['Too dark to see motion, so sound alerts only.', { notices: { hears: true, sees: 'dark' } }],
    ['Alerts are starting up on the iPad…', { notices: { hears: true, sees: null } }],
    ['Alerts stopped. The iPad couldn’t reach RiseLight.', { notices: 'stopped' }],
    ['No more alerts for now. There were too many within an hour.', { notices: 'full' }],
    ['Motion alerts only. The iPad can’t hear the room.', { notices: { hears: false, sees: true }, capture: 'failed' }],
    ['The iPad can’t hear the room right now. Alerts may not come.', { notices: { hears: false, sees: 'dark' }, capture: 'failed' }],
    ['Sound alerts only. Somebody has to allow the camera on the iPad.', { notices: { hears: true, sees: false }, capture: 'ask' }],
    ['No alerts until somebody allows the microphone on the iPad.', { notices: { hears: false, sees: false }, capture: 'ask' }]
  ])('is, for sound and motion: %s', (text, change) => {
    expect(noticeLine({ ...both, ...change }, 'ready')?.text).toBe(text)
  })

  it('asks nobody to reload an iPad that is only on its way', () => {
    for (const change of [{ returning: true }, { arriving: true }]) expect(words({ notices: undefined, capture: null, ...change })?.text).toBe('Alerts are starting up on the iPad…')
  })

  it('doesn’t mind the dark where only sound was chosen', () => {
    expect(words({ notices: { hears: true, sees: 'dark' } })?.tone).toBe('on')
  })
})

describe('the setting', () => {
  const open = (props: Partial<InstanceType<typeof RoomNotices>['$props']> = {}, options: { attachTo?: HTMLElement } = {}) =>
    mount(RoomNotices, { ...options, props: { rooms: [{ ...room, choice: 'off' }, { ...both, id: 'b', displayName: 'Attic' }], phone: 'ready', ...props } })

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

  const state = (sheet: ReturnType<typeof open>) => sheet.findAll('label').map(label => [label.classes('is-chosen'), label.get('input').element.checked])
  const tap = async (sheet: ReturnType<typeof open>, at: number) => {
    const { element } = sheet.findAll('input')[at]
    element.focus()
    element.checked = true
    element.dispatchEvent(new Event('change'))
    await flushPromises()
  }

  it('shows the same choice on the screen and to VoiceOver, from the tap until it is saved or not, and keeps the focus', async () => {
    const off: RoomToTellOf = { ...room, choice: 'off' }
    const OFF = [[true, true], [false, false], [false, false]]
    const sheet = open({ rooms: [off] }, { attachTo: document.body })
    await tap(sheet, 1)
    expect(state(sheet)).toEqual(OFF)
    for (const save of ['saving', 'failed', 'saving', null] as const) {
      sheet.findAll('input')[1].element.checked = true
      await sheet.setProps({ rooms: [{ ...off, save }] })
      expect(state(sheet), String(save)).toEqual(OFF)
      expect(document.activeElement).toBe(sheet.findAll('input')[1].element)
    }
    await sheet.setProps({ rooms: [room] })
    expect(state(sheet)).toEqual([[false, false], [true, true], [false, false]])
    expect(document.activeElement).toBe(sheet.findAll('input')[1].element)
  })

  it('passes on a tap while another choice is on its way: whoever uses it sends the last one', async () => {
    const sheet = open({ rooms: [{ ...room, save: 'saving' }] })
    await tap(sheet, 0)
    expect(sheet.emitted('choose')).toEqual([[room.id, 'off']])
  })

  it('offers to check again for an iPad that stays without alerts, also while the list is new', async () => {
    const sheet = open({ rooms: [{ ...room, notices: null }] })
    expect(sheet.text()).not.toContain('Check again')
    await sheet.setProps({ stuck: true })
    expect(sheet.findAll('button').map(button => button.text())).toContain('Check again')
  })

  it.each<[string, Parameters<typeof open>[0]]>([
    ['Alerts are on for sound. The iPad’s mic is on.', {}],
    ['This phone can’t show alerts yet.', { phone: 'blocked' }],
    ['No alerts yet. This phone isn’t set up for them.', { phone: 'unknown' }],
    ['Can’t check the iPad right now. Alerts may not come.', { stale: true }],
    ['Can’t check the iPad right now. Alerts may not come.', { rooms: [{ ...room, online: null }] }],
    ['Checking the iPad…', { stale: 'checking' }]
  ])('reads out under the room: %s', (text, props) => {
    expect(open({ rooms: [room], ...props }).get('fieldset [role="status"]').text()).toBe(text)
  })

  it('offers to allow notifications only where this phone doesn’t show them', async () => {
    expect(open().find('button').exists()).toBe(false)
    const sheet = open({ phone: 'blocked' })
    await sheet.get('button').trigger('click')
    expect(sheet.emitted('allow')).toHaveLength(1)
  })
})

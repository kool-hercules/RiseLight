import { describe, expect, it } from 'vitest'
import { hearingSummary, isChosen, roomStatus, type RoomFacts } from '../utils/roomStatus'

const facts = (extra: Partial<RoomFacts> = {}): RoomFacts =>
  ({ state: 'connected', off: false, picture: true, sound: true, microphoneDead: false, heardBefore: true, ...extra })

describe('what a room says about itself', () => {
  it.each<[string, Partial<RoomFacts>]>([
    ['Live', {}],
    ['Sound only, no picture', { picture: false }],
    ['No sound arriving', { sound: false }],
    ['Waiting for sound', { sound: false, heardBefore: false }],
    ['Waiting for the iPad', { sound: false, picture: false, heardBefore: false }],
    ['Microphone is silent', { sound: false, microphoneDead: true }],
    ['Off', { off: true, sound: false, picture: false }],
    ['Reconnecting', { state: 'reconnecting' }],
    ['This phone is offline', { state: 'offline' }],
    ['Connecting', { state: 'connecting' }],
    ['Not monitoring', { state: 'error' }]
  ])('%s', (label, extra) => expect(roomStatus(facts(extra)).label).toBe(label))

  it('is only ever good when picture and sound both arrive', () => {
    for (const state of ['connected', 'connecting', 'reconnecting', 'offline', 'error', 'disabled'] as const) {
      for (const picture of [true, false]) for (const sound of [true, false]) for (const microphoneDead of [true, false]) {
        const good = roomStatus(facts({ state, picture, sound, microphoneDead })).tone === 'good'
        expect(good).toBe(state === 'connected' && picture && sound && !microphoneDead)
      }
    }
  })

  it('believes arriving sound over a list that is half a minute old', () => {
    expect(roomStatus(facts({ off: true })).label).toBe('Live')
  })
})

describe('what is being heard', () => {
  const room = (name: string, extra = {}) => ({ name, chosen: true, hearing: true, blocked: false, ...extra })
  const silent = { hearing: false }
  const unchosen = { chosen: false, hearing: false }

  it('names exactly the rooms that are heard', () => {
    expect(hearingSummary([room('Maya'), room('Leo')])).toBe('Hearing Maya and Leo')
    expect(hearingSummary([room('Maya'), room('Leo', unchosen)])).toBe('Hearing Maya only')
    expect(hearingSummary([room('Maya'), room('Leo', silent)])).toBe('Hearing Maya. No sound from Leo')
    expect(hearingSummary([room('Maya', silent), room('Leo', unchosen)])).toBe('No sound from Maya right now')
    expect(hearingSummary([room('Maya', silent), room('Leo', silent)])).toBe('No sound from Maya or Leo right now')
  })

  it('claims nothing while the browser holds sound back', () => {
    expect(hearingSummary([room('Maya'), room('Leo', { hearing: false, blocked: true })])).toBe('Sound is off until you tap')
  })

  it('defaults cover both rooms', () => {
    expect([isChosen('both', 'a'), isChosen('a', 'a'), isChosen('a', 'b')]).toEqual([true, true, false])
  })
})

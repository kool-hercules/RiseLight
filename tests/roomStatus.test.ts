import { describe, expect, it } from 'vitest'
import { hearingSummary, loudLabel, roomStatus, type RoomFacts } from '../utils/roomStatus'

const facts = (extra: Partial<RoomFacts> = {}): RoomFacts =>
  ({ state: 'connected', off: false, picture: 'moving', sound: true, microphone: 'live', speaker: 'playing', heardBefore: true, ...extra })

describe('what a room says about itself', () => {
  it.each<[string, Partial<RoomFacts>]>([
    ['Live', {}],
    ['Someone’s talking', { talks: 'someone' }],
    ['You’re talking', { talks: 'you', microphone: 'unknown' }],
    // Nothing that is wrong is hidden by it.
    ['Microphone is silent', { talks: 'someone', microphone: 'dead' }],
    ['No sound arriving', { talks: 'someone', sound: false }],
    ['Picture frozen', { talks: 'you', picture: 'frozen' }],
    ['Muted', { talks: 'someone', speaker: 'muted' }],
    ['Sound only, no picture', { picture: 'none' }],
    ['Sound only, no picture', { picture: 'missing' }],
    ['Waiting for picture', { picture: 'waiting' }],
    ['Picture frozen', { picture: 'frozen' }],
    ['Picture not checked', { picture: 'unchecked' }],
    ['Picture and microphone not checked', { picture: 'unchecked', microphone: 'unknown' }],
    ['Microphone not checked', { microphone: 'unknown' }],
    ['Picture only, no sound yet', { speaker: 'blocked' }],
    ['Muted', { speaker: 'muted' }],
    ['Muted, microphone not checked', { speaker: 'muted', microphone: 'unknown' }],
    ['Microphone is silent', { speaker: 'muted', microphone: 'dead' }],
    ['No sound arriving', { sound: false }],
    ['Waiting for sound', { sound: false, heardBefore: false }],
    ['Waiting for the iPad', { sound: false, picture: 'none', heardBefore: false }],
    ['Microphone is silent', { sound: false, microphone: 'dead' }],
    ['Off', { off: true, sound: false, picture: 'none' }],
    ['Needs someone to tap Allow', { capture: 'ask', sound: false, picture: 'none' }],
    ['Needs camera permission', { capture: 'blocked', sound: false, picture: 'none', off: true }],
    ['Camera or microphone failed', { capture: 'failed', picture: 'none' }],
    ['Camera or microphone failed', { capture: 'failed' }],
    ['Camera failed', { capture: 'camera', picture: 'none' }],
    ['Camera blocked', { capture: 'camera-blocked', picture: 'none' }],
    ['Microphone is silent', { capture: 'camera', sound: false, microphone: 'dead' }],
    ['Microphone is silent', { capture: 'failed', sound: false, microphone: 'dead' }],
    ['Off · last seen a while ago', { off: true, sound: false, picture: 'none', lastSeenAt: 'unknown' }],
    ['Reconnecting', { state: 'reconnecting', capture: 'failed' }],
    ['Reconnecting', { state: 'reconnecting' }],
    ['This phone is offline', { state: 'offline' }],
    ['Connecting', { state: 'connecting' }],
    ['Not monitoring', { state: 'error' }]
  ])('%s', (label, extra) => expect(roomStatus(facts(extra)).label).toBe(label))

  it('says that a room is loud without hiding what is wrong with it', () => {
    expect(loudLabel('Live', false)).toBe('Live')
    expect(loudLabel('Live', true)).toBe('Loud now')
    expect(loudLabel('Muted', true)).toBe('Loud now · Muted')
    expect(loudLabel('Picture frozen', true)).toBe('Loud now · Picture frozen')
  })

  it('is only ever good when the picture moves and a working microphone is heard from this phone', () => {
    for (const state of ['connected', 'connecting', 'reconnecting', 'offline', 'error', 'disabled'] as const) {
      for (const picture of ['none', 'waiting', 'missing', 'frozen', 'unchecked', 'moving'] as const) for (const sound of [true, false]) for (const microphone of ['live', 'dead', 'unknown'] as const) for (const speaker of ['playing', 'muted', 'blocked'] as const) {
        const good = roomStatus(facts({ state, picture, sound, microphone, speaker })).tone === 'good'
        expect(good).toBe(state === 'connected' && picture === 'moving' && sound && microphone === 'live' && speaker === 'playing')
      }
    }
  })

  it('believes arriving sound over a list that is half a minute old', () => {
    expect(roomStatus(facts({ off: true })).label).toBe('Live')
  })
})

describe('what is being heard', () => {
  const room = (name: string, extra = {}) => ({ name, chosen: true, playing: true, checked: true, blocked: false, ...extra })
  const silent = { playing: false }
  const unchosen = { chosen: false, playing: false }

  it('names exactly the rooms that are heard', () => {
    expect(hearingSummary([room('Maya'), room('Leo')])).toBe('Hearing Maya and Leo')
    expect(hearingSummary([room('Maya'), room('Leo', unchosen)])).toBe('Hearing Maya only')
    expect(hearingSummary([room('Maya'), room('Leo', silent)])).toBe('No sound from Leo. Hearing Maya')
    expect(hearingSummary([room('Maya', silent), room('Leo', unchosen)])).toBe('No sound from Maya right now')
    expect(hearingSummary([room('Maya', silent), room('Leo', silent)])).toBe('No sound from Maya or Leo right now')
  })

  it('never says hearing where the microphone can\'t be checked', () => {
    const unchecked = { checked: false }
    expect(hearingSummary([room('Maya', unchecked), room('Leo', unchecked)])).toBe("Playing Maya and Leo, but this phone can't check the microphones")
    expect(hearingSummary([room('Maya', unchecked), room('Leo', unchosen)])).toBe("Playing Maya only, but this phone can't check the microphone")
    expect(hearingSummary([room('Maya', silent), room('Leo', unchecked)])).toBe("No sound from Maya. Playing Leo, but this phone can't check the microphone")
  })

  it('claims nothing while the browser holds sound back', () => {
    expect(hearingSummary([room('Maya'), room('Leo', { playing: false, blocked: true })])).toBe('Sound is off until you tap')
  })

  it('says that every room is muted', () => {
    expect(hearingSummary([])).toBe('Every room is muted')
  })
})

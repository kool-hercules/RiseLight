import { describe, expect, it } from 'vitest'
import { isMadeUpName, suggestNurseryName } from '../utils/nurseryNames'
import { readCode } from '../utils/riseLightCode'

const claim = 'c'.repeat(43)
const invite = 'i'.repeat(43)
const nothing = { claim: null, invite: null, join: null, name: null }

describe('reading any code RiseLight shows', () => {
  it.each([
    ['an iPad joining a family', `https://riselight.test/monitor/?claim=${claim}#nursery=Blue+room`, { claim, name: 'Blue room' }],
    ['an iPad linking a phone', `https://riselight.test/monitor/?invite=${invite}`, { invite }],
    ['one code for both', `https://riselight.test/monitor/?invite=${invite}&claim=${claim}#nursery=Blue+room`, { claim, invite, name: 'Blue room' }],
    ['the same the other way round', `https://riselight.test/monitor?claim=${claim}&invite=${invite}`, { claim, invite }],
    ['the first app’s own link', `riselight://pair?invite=${invite}`, { invite }],
    ['an invitation from a phone', `https://riselight.test/join/#i=${invite}&t=device`, { join: { token: invite, forOwnPhone: true } }],
    ['its short code', 'rl-7k2m9-qxdpa', { join: { code: '7K2M9QXDPA' } }],
    ['a bare secret, which could be either', ` ${claim} `, { claim, invite: claim }],
    ['half a code that is damaged', `https://riselight.test/monitor/?invite=${invite}&claim=short`, { invite }]
  ])('%s', (_what, payload, parts) => {
    expect(readCode(payload)).toEqual({ ...nothing, ...parts })
  })

  it.each(['', 'https://example.com/menu', `https://riselight.test/other/?claim=${claim}`, 'https://riselight.test/monitor/', 'WIFI:S:home;T:WPA;P:secret;;'])('nothing in %j', payload => {
    expect(readCode(payload)).toBeNull()
  })
})

it('knows the names no parent chose', () => {
  expect(isMadeUpName(suggestNurseryName())).toBe(true)
  expect(isMadeUpName('Nursery')).toBe(true)
  expect(isMadeUpName('Blue room')).toBe(false)
  expect(isMadeUpName('Fox')).toBe(false)
})

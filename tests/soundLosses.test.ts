// @vitest-environment happy-dom
import { beforeEach, expect, it } from 'vitest'
import { noteSoundLoss, soundLosses } from '../utils/soundLosses'

beforeEach(() => localStorage.clear())
const hour = 3_600_000
const now = 100 * hour

it('keeps each room\'s losses for a day, and completes the one that lasted', () => {
  noteSoundLoss({ room: 'a', kind: 'lost', from: now, until: null }, now)
  noteSoundLoss({ room: 'b', kind: 'lost', from: now, until: null }, now)
  noteSoundLoss({ room: 'a', kind: 'lost', from: now, until: now + 5_000 }, now + 5_000)
  noteSoundLoss({ room: 'a', kind: 'unchecked', from: now + hour, until: now + 2 * hour }, now + 2 * hour)
  expect(soundLosses('a', now + 3 * hour)).toEqual([
    { room: 'a', kind: 'lost', from: now, until: now + 5_000 },
    { room: 'a', kind: 'unchecked', from: now + hour, until: now + 2 * hour }
  ])
  expect(soundLosses('b', now + 3 * hour)).toEqual([{ room: 'b', kind: 'lost', from: now, until: null }])
  expect(soundLosses('a', now + 25 * hour).map(entry => entry.kind)).toEqual(['unchecked'])
})

it('starts over from a list it can\'t read, and never grows without end', () => {
  localStorage.setItem('riselight.monitor.soundLosses', '{"x":')
  expect(soundLosses('a', now)).toEqual([])
  for (let i = 0; i < 300; i++) noteSoundLoss({ room: 'a', kind: 'lost', from: now + i, until: now + i }, now)
  expect(soundLosses('a', now)).toHaveLength(200)
})

it('never pushes out a loss for the lines of a page that was opened', () => {
  noteSoundLoss({ room: 'a', kind: 'lost', from: now, until: now + 1 }, now)
  for (let i = 1; i <= 500; i++) noteSoundLoss({ room: 'b', kind: 'opened', from: now + i, until: now + i }, now)
  expect(soundLosses('a', now)).toHaveLength(1)
  expect(soundLosses('b', now)).toHaveLength(199)
  expect(soundLosses('b', now).at(-1)!.from).toBe(now + 500)
  for (let i = 1; i < 200; i++) noteSoundLoss({ room: 'a', kind: 'lost', from: now + i, until: now + i }, now)
  noteSoundLoss({ room: 'b', kind: 'opened', from: now + 600, until: now + 600 }, now)
  expect(soundLosses('a', now)).toHaveLength(200)
})

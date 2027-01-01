// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../utils/talk/talkSpeaker', () => ({ createTalkSpeaker: () => ({ state: () => 'ready', allow: () => undefined, close: () => undefined }) }))
vi.mock('../utils/talk/directTalk', () => ({ createDirectTalk: () => ({}) }))

import { useRoomSpeaker } from '../composables/useRoomSpeaker'
import { heardServerTime } from '../utils/sharedMinute'

// When the iPad asks by itself whether parents may still talk.

const asked: string[] = []
const speaker = () => useRoomSpeaker({
  muffle: async () => undefined, microphone: () => null, ownSound: () => undefined, changed: () => undefined,
  ask: async () => { asked.push(new Date().toISOString().slice(11, 19)); return true }
})
let here: ReturnType<typeof speaker>
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2027-01-01T20:17:03Z'))
  heardServerTime(Date.now())
  asked.length = 0
  here = speaker()
  here.permit(true)
})
afterEach(() => {
  here.off()
  vi.useRealTimers()
})

it('asks in the minute every iPad asks our server, whenever it began', async () => {
  await vi.advanceTimersByTimeAsync(3 * 60 * 60_000)
  expect(asked).toEqual(['21:00:35', '22:00:35', '23:00:35'])
})

it('doesn’t ask when the answer to who may watch has just said it', async () => {
  for (let hour = 0; hour < 3; hour++) {
    // Half a minute after the hour, and a second for the answer.
    await vi.advanceTimersByTimeAsync(Date.parse(`2027-01-01T${21 + hour}:00:31Z`) - Date.now())
    here.stillOn(true)
  }
  expect(asked).toEqual([])
})

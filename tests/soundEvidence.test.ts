import { describe, expect, it } from 'vitest'
import { createLossCount, createSoundEvidence, MICROPHONE_WINDOW_MS, RING_AFTER_MS, roomPeak } from '../utils/soundEvidence'

const QUIET = 4 / 32767

describe('proof that a room can be heard', () => {
  it('needs bytes that keep arriving, not a connection that says so', () => {
    const evidence = createSoundEvidence()
    expect(evidence.isArriving(0)).toBe(false)
    evidence.record({ bytes: 100, peak: QUIET }, 0)
    expect(evidence.isArriving(0)).toBe(true)
    evidence.record({ bytes: 100, peak: QUIET }, 3_000)
    expect(evidence.isArriving(3_000)).toBe(true)
    evidence.record({ bytes: 100, peak: QUIET }, 3_001)
    expect(evidence.isArriving(3_001)).toBe(false)
  })

  it('takes a smaller total as a new stream that still has to prove itself', () => {
    const evidence = createSoundEvidence()
    evidence.record({ bytes: 9_000, peak: QUIET }, 0)
    evidence.record({ bytes: 50, peak: QUIET }, 4_000)
    expect(evidence.isArriving(4_000)).toBe(false)
    evidence.record({ bytes: 90, peak: QUIET }, 5_000)
    expect(evidence.isArriving(5_000)).toBe(true)
  })

  it('stops at once when the track goes', () => {
    const evidence = createSoundEvidence()
    evidence.record({ bytes: 100, peak: QUIET }, 0)
    evidence.record(null, 1_000)
    expect(evidence.isArriving(1_000)).toBe(false)
  })

  it('never takes bytes counted before a gap for new ones', () => {
    const evidence = createSoundEvidence()
    evidence.record({ bytes: 9_000, peak: QUIET }, 0)
    evidence.record(null, 20_000)
    evidence.record({ bytes: 9_000, peak: QUIET }, 21_000)
    expect(evidence.isArriving(21_000)).toBe(false)
    evidence.record({ bytes: 9_100, peak: QUIET }, 22_000)
    expect(evidence.isArriving(22_000)).toBe(true)
  })

  const run = (peak: number | null, seconds: number) => {
    const evidence = createSoundEvidence()
    for (let s = 0; s <= seconds; s++) evidence.record({ bytes: 100 * (s + 1), peak }, s * 1_000)
    return evidence.microphone(seconds * 1_000)
  }

  it('calls a microphone dead after ten seconds of digital silence', () => {
    expect(run(0, MICROPHONE_WINDOW_MS / 1_000 - 1)).toBe('unknown')
    expect(run(0, MICROPHONE_WINDOW_MS / 1_000)).toBe('dead')
  })

  it('never does so for a quiet room, or where loudness can\'t be measured', () => {
    expect(run(QUIET, 600)).toBe('live')
    expect(run(null, 600)).toBe('unknown')
  })

  it('takes one sound as proof of life, and does not blame the microphone for a lost connection', () => {
    const evidence = createSoundEvidence()
    for (let s = 0; s <= 9; s++) evidence.record({ bytes: 100 * (s + 1), peak: 0 }, s * 1_000)
    evidence.record({ bytes: 1_100, peak: QUIET }, 10_000)
    evidence.record({ bytes: 1_200, peak: 0 }, 11_000)
    expect(evidence.microphone(20_000)).toBe('live')
    for (let s = 12; s <= 40; s++) evidence.record({ bytes: 1_200, peak: 0 }, s * 1_000)
    expect(evidence.microphone(40_000)).toBe('unknown')
  })
})

describe('a room on the home Wi-Fi', () => {
  const after = (decoded: number | null, said: number | null) => {
    const evidence = createSoundEvidence()
    for (let at = 0; at <= MICROPHONE_WINDOW_MS + 1_000; at += 1_000) evidence.record({ bytes: at + 1, peak: roomPeak(decoded, said) }, at)
    return evidence.microphone(MICROPHONE_WINDOW_MS + 1_000)
  }
  it('knows a dead microphone by what the iPad says, and by the constant its zeros decode to', () => {
    expect(after(1 / 32767, 0)).toBe('dead')
    expect(after(1 / 32767, null)).toBe('dead')
    expect(after(null, 0)).toBe('dead')
  })
  it('takes the iPad\'s word for a very quiet room, and never calls one dead that it can\'t measure', () => {
    expect(after(1 / 32767, 0.00001)).toBe('live')
    expect(after(QUIET, null)).toBe('live')
    expect(after(null, null)).toBe('unknown')
  })
})

describe('since when a room is lost for the ring', () => {
  const count = () => {
    const loss = createLossCount(0)
    let at = 0
    const due: number[] = []
    const run = (seconds: number, real: boolean) => {
      for (let second = 0; second < seconds; second++) {
        at += 1_000
        loss.look(real, at)
        const since = loss.since(at)
        if (since !== null && at - since >= RING_AFTER_MS) due.push(at / 1_000)
      }
    }
    return { loss, run, due, sleep: (seconds: number) => { at += seconds * 1_000 } }
  }
  it('counts from the last sound', () => {
    const { run, due } = count()
    run(60, true)
    run(119, false)
    expect(due).toEqual([])
    run(1, false)
    expect(due).toEqual([180])
  })
  it('is not started over by a second of sound every 100 seconds', () => {
    const { run, due } = count()
    run(60, true)
    for (let round = 0; round < 3; round++) { run(99, false); run(1, true) }
    expect(due[0]).toBeGreaterThanOrEqual(180)
    expect(due[0]).toBeLessThan(190)
  })
  it('is started over by 10 seconds of steady sound', () => {
    const { run, due } = count()
    run(60, true)
    run(110, false)
    run(12, true)
    run(110, false)
    expect(due).toEqual([])
  })
  it('never rings for a room that is heard most of the time', () => {
    const { run, due } = count()
    for (let round = 0; round < 100; round++) { run(8, true); run(5, false) }
    expect(due).toEqual([])
  })
  it('starts with the first sound, however late that comes', () => {
    const { run, due } = count()
    run(600, false)
    due.length = 0
    run(2, true)
    run(100, false)
    expect(due).toEqual([])
  })
  it('starts again with the first sound after the page was asleep, but still counts a loss that lasts', () => {
    const slept = count()
    slept.run(60, true)
    slept.run(5, false)
    slept.sleep(3_600)
    slept.run(3, true)
    slept.run(100, false)
    expect(slept.due).toEqual([])
    const lost = count()
    lost.run(60, true)
    lost.run(5, false)
    lost.sleep(3_600)
    lost.run(1, false)
    expect(lost.due).toHaveLength(1)
  })
})

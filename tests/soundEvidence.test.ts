import { describe, expect, it } from 'vitest'
import { createSoundEvidence, MICROPHONE_WINDOW_MS, peakAtHome } from '../utils/soundEvidence'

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
    for (let at = 0; at <= MICROPHONE_WINDOW_MS + 1_000; at += 1_000) evidence.record({ bytes: at + 1, peak: peakAtHome(decoded, said) }, at)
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

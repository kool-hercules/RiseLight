import { describe, expect, it } from 'vitest'
import { createPictureEvidence, type PictureState } from '../utils/pictureEvidence'

/** Looks once a second at the frames shown; the states seen. */
const watch = (frames: (number | null)[], paused: (second: number) => boolean = () => false, evidence = createPictureEvidence(), from = 0): PictureState[] =>
  frames.map((count, second) => evidence.look(count, paused(from + second), (from + second) * 1_000))
const still = (count: number, seconds: number) => Array<number>(seconds).fill(count)

describe('proof that a picture moves', () => {
  it('is live once a new frame comes, and frozen after five seconds without', () => {
    expect(watch([0, 15, ...still(15, 6)])).toEqual(['waiting', 'moving', 'moving', 'moving', 'moving', 'moving', 'frozen', 'frozen'])
  })

  it('takes one frame every few seconds as a slow picture, not a frozen one', () => {
    const slow = Array.from({ length: 60 }, (_, second) => Math.floor(second / 4))
    expect(watch(slow).slice(4)).not.toContain('frozen')
  })

  it('moves again with the first new frame', () => {
    expect(watch([0, 15, ...still(15, 6), 16]).at(-1)).toBe('moving')
  })

  it('counts a pause at once', () => {
    expect(watch([0, 15, 15], second => second === 2).at(-1)).toBe('frozen')
  })

  it('says none came rather than frozen when there never was one', () => {
    expect(watch(still(0, 8)).at(-1)).toBe('missing')
  })

  it('doesn\'t take a smaller count for a new frame', () => {
    expect(watch([0, 900, ...still(900, 6), 3, 3]).slice(-2)).toEqual(['frozen', 'frozen'])
  })

  it('gives a page that comes back time, without calling the old picture live', () => {
    const evidence = createPictureEvidence()
    watch([0, 15], undefined, evidence)
    evidence.returned()
    expect(watch([15, 15, 15, 40], undefined, evidence, 60)).toEqual(['waiting', 'waiting', 'waiting', 'moving'])
    evidence.returned()
    expect(watch(still(40, 6), undefined, evidence, 120).at(-1)).toBe('frozen')
  })

  it('knows nothing about the time a page was stuck, but doesn\'t clear a frozen picture for it', () => {
    const evidence = createPictureEvidence()
    watch([0, 15], undefined, evidence)
    expect(evidence.look(15, false, 40_000)).toBe('waiting')
    watch(still(15, 6), undefined, evidence, 41)
    expect(evidence.look(15, false, 90_000)).toBe('frozen')
  })

  it('judges only pauses where frames can\'t be counted', () => {
    expect(watch([null, null, ...Array(9).fill(null)]).at(-1)).toBe('moving')
    expect(watch([null, null, null], second => second === 2).at(-1)).toBe('frozen')
  })
})

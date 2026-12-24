import { describe, expect, it } from 'vitest'
import { createPictureEvidence, type PictureState } from '../utils/pictureEvidence'

/** Looks once a second at the frames counted; the states seen. */
const watch = (frames: (number | null)[], paused: (second: number) => boolean = () => false, evidence = createPictureEvidence(), from = 0, picture = true): PictureState[] =>
  frames.map((count, second) => evidence.look({ frames: count, picture, paused: paused(from + second) }, (from + second) * 1_000))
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
    expect(watch(still(0, 8), undefined, undefined, 0, false).at(-1)).toBe('missing')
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
    expect(evidence.look({ frames: 15, picture: true, paused: false }, 40_000)).toBe('waiting')
    watch(still(15, 6), undefined, evidence, 41)
    expect(evidence.look({ frames: 15, picture: true, paused: false }, 90_000)).toBe('frozen')
  })

  it.each([['has no count', null], ['always counts zero', 0]])('says it can\'t tell in a browser that %s, except for a pause', (_, count) => {
    const seen = watch(Array(30).fill(count))
    expect(new Set(seen)).toEqual(new Set(['waiting', 'unchecked']))
    expect(seen.at(-1)).toBe('unchecked')
    expect(watch(Array(12).fill(count), second => second >= 8).at(-1)).toBe('frozen')
  })

  it('still knows a frozen picture when only its first frames were counted', () => {
    expect(watch(still(3, 8)).at(-1)).toBe('frozen')
  })
})

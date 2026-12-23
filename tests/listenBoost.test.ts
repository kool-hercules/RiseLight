// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  dbToGain,
  DEFAULT_LISTEN_BOOST,
  LISTEN_BOOST_DB,
  LISTEN_BOOST_STORAGE_KEY,
  LISTEN_BOOSTS,
  nativeBoostGain,
  createListenGraph,
  nextListenBoost,
  readListenBoost,
  softClip,
  softClipCurve,
  writeListenBoost
} from '../utils/listenBoost'

// The chain's real output (levels, no clipping) is rendered in a browser by
// e2e/listenBoost.spec.ts; Web Audio's compressor adds its own makeup gain, so
// a static model here would mislead.

describe('listening boost levels', () => {
  it('cycles Normal, Loud, Louder, Max and back', () => {
    expect(LISTEN_BOOSTS.map(nextListenBoost)).toEqual(['loud', 'louder', 'max', 'normal'])
  })

  it('starts boosted, since a quiet nursery is the norm', () => {
    expect(DEFAULT_LISTEN_BOOST).toBe('louder')
  })

  it('maps to native gains within LiveKit iOS range (1 to 10)', () => {
    expect(nativeBoostGain('normal')).toBe(1)
    expect(nativeBoostGain('loud')).toBeCloseTo(3.16, 2)
    expect(nativeBoostGain('louder')).toBeCloseTo(5.62, 2)
    expect(nativeBoostGain('max')).toBe(10)
    // Every level is a distinct step up to the ceiling.
    const gains = (['normal', 'loud', 'louder', 'max'] as const).map(nativeBoostGain)
    expect(new Set(gains).size).toBe(4)
    expect([...gains].sort((a, b) => a - b)).toEqual(gains)
  })

  it('adds 12 dB per level on the web', () => {
    expect(LISTEN_BOOSTS.map(boost => LISTEN_BOOST_DB[boost])).toEqual([0, 12, 24, 36])
  })

  it('converts dB to linear gain', () => {
    expect(dbToGain(0)).toBe(1)
    expect(dbToGain(20)).toBeCloseTo(10)
    expect(dbToGain(-6)).toBeCloseTo(0.501, 3)
  })
})

describe('soft clip', () => {
  it('passes everything under the knee unchanged', () => {
    for (const x of [-0.8, -0.5, -0.01, 0, 0.3, 0.8]) expect(softClip(x)).toBeCloseTo(x, 12)
  })

  it('never reaches full scale, and stays in order', () => {
    const curve = softClipCurve()
    expect(Math.max(...curve)).toBeLessThan(0.96)
    expect(Math.min(...curve)).toBeGreaterThan(-0.96)
    for (let index = 1; index < curve.length; index++) expect(curve[index]).toBeGreaterThanOrEqual(curve[index - 1])
    expect(curve[(curve.length - 1) / 2]).toBe(0)
  })
})

describe('listening boost storage', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('round-trips a choice and ignores junk', () => {
    expect(readListenBoost()).toBe('louder')
    writeListenBoost('max')
    expect(localStorage.getItem(LISTEN_BOOST_STORAGE_KEY)).toBe('max')
    expect(readListenBoost()).toBe('max')
    localStorage.setItem(LISTEN_BOOST_STORAGE_KEY, 'eleven')
    expect(readListenBoost()).toBe('louder')
  })

  it('survives storage that throws (private mode)', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    expect(readListenBoost()).toBe('louder')
    expect(() => writeListenBoost('loud')).not.toThrow()
  })
})

describe('building the listen graph', () => {
  it('disconnects every node it made if a later one fails', () => {
    const made: { disconnect: ReturnType<typeof vi.fn> }[] = []
    const node = () => {
      const created = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } }
      made.push(created)
      return created
    }
    const context = {
      currentTime: 0,
      destination: {},
      createMediaStreamSource: node,
      createGain: node,
      createDynamicsCompressor: () => { throw new Error('unsupported') },
      createWaveShaper: node
    }
    expect(() => createListenGraph(context as never, {} as MediaStream, 'louder', false)).toThrow('unsupported')
    expect(made.length).toBeGreaterThan(0)
    for (const created of made) expect(created.disconnect).toHaveBeenCalled()
  })
})

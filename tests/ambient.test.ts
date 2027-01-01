import { describe, expect, it, vi } from 'vitest'
import {
  ANALYSER_FFT_SIZE,
  createAmbientPlayer,
  isResumableState,
  generateBrown,
  generatePink,
  generateWhite
} from '../utils/ambient'

// A fake of the slice of Web Audio the ambient engine uses, so its play/switch/
// fade state machine can be exercised without a real AudioContext.
class FakeParam {
  value = 0
  setValueAtTime = vi.fn((v: number) => { this.value = v })
  linearRampToValueAtTime = vi.fn()
  setTargetAtTime = vi.fn((v: number) => { this.value = v })
  cancelScheduledValues = vi.fn()
}

class FakeGain {
  gain = new FakeParam()
  connect = vi.fn()
}

class FakeBufferSource {
  buffer: unknown = null
  loop = false
  connect = vi.fn()
  start = vi.fn()
  stop = vi.fn()
}

class FakeOscillator {
  type = 'sine'
  frequency = new FakeParam()
  connect = vi.fn()
  start = vi.fn()
  stop = vi.fn()
}

class FakeFilter {
  type = 'lowpass'
  frequency = new FakeParam()
  Q = new FakeParam()
  connect = vi.fn()
}

class FakeBuffer {
  private channel: Float32Array
  constructor(length: number) {
    this.channel = new Float32Array(length)
  }
  getChannelData() {
    return this.channel
  }
}

class FakeAudioContext {
  currentTime = 0
  sampleRate = 44_100
  destination = {}
  bufferSources: FakeBufferSource[] = []
  oscillators: FakeOscillator[] = []
  gains: FakeGain[] = []
  decodeAudioData: (bytes: ArrayBuffer) => Promise<unknown>

  statechangeListeners: Array<() => void> = []

  constructor(
    public state: 'suspended' | 'running' | 'closed' | 'interrupted' = 'suspended',
    decode?: (bytes: ArrayBuffer) => Promise<unknown>
  ) {
    this.decodeAudioData = decode ?? (async () => new FakeBuffer(1024))
  }

  resume = vi.fn(async () => { this.state = 'running' })
  close = vi.fn(async () => { this.state = 'closed' })

  addEventListener(type: string, listener: () => void) {
    if (type === 'statechange') {
      this.statechangeListeners.push(listener)
    }
  }

  // What the browser does when the OS interrupts or restores audio.
  setState(state: FakeAudioContext['state']) {
    this.state = state
    for (const listener of this.statechangeListeners) {
      listener()
    }
  }

  createGain() {
    const gain = new FakeGain()
    this.gains.push(gain)
    return gain as unknown as GainNode
  }
  createBufferSource() {
    const src = new FakeBufferSource()
    this.bufferSources.push(src)
    return src as unknown as AudioBufferSourceNode
  }
  createBuffer(_channels: number, length: number) {
    return new FakeBuffer(length) as unknown as AudioBuffer
  }
  createBiquadFilter() {
    return new FakeFilter() as unknown as BiquadFilterNode
  }
  createOscillator() {
    const osc = new FakeOscillator()
    this.oscillators.push(osc)
    return osc as unknown as OscillatorNode
  }
}

describe('ambient noise generators', () => {
  const cases: Array<[string, (n: number) => Float32Array]> = [
    ['white', generateWhite],
    ['pink', generatePink],
    ['brown', generateBrown]
  ]

  for (const [name, generate] of cases) {
    it(`${name} produces finite in-range samples with no DC offset`, () => {
      const data = generate(4096)
      expect(data).toHaveLength(4096)

      let sum = 0
      for (const sample of data) {
        expect(Number.isFinite(sample)).toBe(true)
        expect(Math.abs(sample)).toBeLessThanOrEqual(1)
        sum += sample
      }
      expect(Math.abs(sum / data.length)).toBeLessThan(1e-6)
    })
  }
})

describe('ambient player', () => {
  it('plays a looping buffer source through a master gain', async () => {
    const ctx = new FakeAudioContext('suspended')
    const player = createAmbientPlayer({ factory: () => ctx as never })

    await player.play('white')

    expect(ctx.resume).toHaveBeenCalled()
    expect(player.isPlaying()).toBe(true)
    expect(player.currentId()).toBe('white')
    expect(ctx.bufferSources).toHaveLength(1)
    expect(ctx.bufferSources[0].loop).toBe(true)
    expect(ctx.bufferSources[0].start).toHaveBeenCalledTimes(1)
  })

  it('stops the previous source before starting a new one on switch', async () => {
    const ctx = new FakeAudioContext('suspended')
    const player = createAmbientPlayer({ factory: () => ctx as never })

    await player.play('white')
    const first = ctx.bufferSources[0]
    await player.play('pink')

    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(player.currentId()).toBe('pink')
    expect(ctx.bufferSources.length).toBeGreaterThanOrEqual(2)
  })

  it('resolves false from play() and prime() while autoplay is blocked', async () => {
    const ctx = new FakeAudioContext('suspended')
    ctx.resume = vi.fn(async () => {})
    const player = createAmbientPlayer({ factory: () => ctx as never })

    await expect(player.play('rain')).resolves.toBe(false)
    await expect(player.prime()).resolves.toBe(false)
    expect(player.isPlaying()).toBe(false)
  })

  it('clamps volume to 0..1 on the master gain', async () => {
    const ctx = new FakeAudioContext('suspended')
    const player = createAmbientPlayer({ factory: () => ctx as never })

    await player.prime()
    player.setVolume(2)

    const master = ctx.gains[0]
    expect(master.gain.setTargetAtTime).toHaveBeenCalledWith(1, expect.any(Number), expect.any(Number))

    player.setVolume(-1)
    expect(master.gain.value).toBe(0)
  })

  it('feeds an analyser ahead of the volume so the sound icons can read it', async () => {
    const analyser = {
      fftSize: 2048,
      smoothingTimeConstant: 0.8,
      getByteFrequencyData: vi.fn((out: Uint8Array) => out.fill(7)),
      getFloatTimeDomainData: vi.fn((out: Float32Array) => out.fill(0.25))
    }
    const ctx = new FakeAudioContext('suspended') as FakeAudioContext & { createAnalyser: () => unknown }
    ctx.createAnalyser = () => analyser
    const player = createAmbientPlayer({ factory: () => ctx as never })
    const frequency = new Uint8Array(ANALYSER_FFT_SIZE / 2)
    const timeDomain = new Float32Array(ANALYSER_FFT_SIZE)

    await player.prime()
    expect(player.readAudio(frequency, timeDomain)).toBe(false) // nothing playing yet

    await player.play('rain')
    expect(analyser.fftSize).toBe(ANALYSER_FFT_SIZE)
    const [master, bus] = ctx.gains
    expect(bus.connect).toHaveBeenCalledWith(master)
    expect(bus.connect).toHaveBeenCalledWith(analyser)
    expect(player.readAudio(frequency, timeDomain)).toBe(true)
    expect(frequency[0]).toBe(7)
    expect(timeDomain[0]).toBe(0.25)
    expect(player.sampleRate()).toBe(44_100)

    await player.stop()
    expect(player.readAudio(frequency, timeDomain)).toBe(false)
  })

  it('still plays when the context has no analyser; readAudio just reports nothing', async () => {
    const ctx = new FakeAudioContext('suspended')
    const player = createAmbientPlayer({ factory: () => ctx as never })

    await player.play('fan')
    expect(player.isPlaying()).toBe(true)
    expect(player.readAudio(new Uint8Array(256), new Float32Array(512))).toBe(false)
  })

  it('fades out and stops', async () => {
    const ctx = new FakeAudioContext('suspended')
    const player = createAmbientPlayer({ factory: () => ctx as never })

    await player.play('ocean')
    const source = ctx.bufferSources[0]
    await player.fadeOutAndStop(20)

    expect(source.stop).toHaveBeenCalledTimes(1)
    expect(player.isPlaying()).toBe(false)
    expect(player.currentId()).toBe(null)
  })

  it('no-ops without throwing when Web Audio is unavailable', async () => {
    const player = createAmbientPlayer({ factory: () => null })

    await expect(player.prime()).resolves.toBe(true)
    await expect(player.play('white')).resolves.toBe(true)
    expect(player.isPlaying()).toBe(false)
    player.setVolume(0.5)
    await expect(player.fadeOutAndStop(5)).resolves.toBeUndefined()
  })

  it('falls back to the synth approximation when a recording fails to decode', async () => {
    const decode = vi.fn(async () => { throw new Error('bad audio') })
    const ctx = new FakeAudioContext('suspended', decode)
    const player = createAmbientPlayer({
      factory: () => ctx as never,
      assetUrlFor: () => '/sounds/rain.m4a',
      loadArrayBuffer: async () => new ArrayBuffer(8)
    })

    await player.play('rain')

    expect(decode).toHaveBeenCalledTimes(1)
    // Despite the failed recording, the synth voice plays.
    expect(player.isPlaying()).toBe(true)
    expect(player.currentId()).toBe('rain')
    expect(ctx.bufferSources.length).toBeGreaterThanOrEqual(1)
  })

  it('uses a decoded recording when one is available', async () => {
    const decode = vi.fn(async () => new FakeBuffer(2048))
    const ctx = new FakeAudioContext('suspended', decode)
    const load = vi.fn(async () => new ArrayBuffer(8))
    const player = createAmbientPlayer({
      factory: () => ctx as never,
      assetUrlFor: () => '/sounds/rain.m4a',
      loadArrayBuffer: load
    })

    await player.play('rain')
    // Re-selecting the same recording reuses the decoded buffer (cache).
    await player.play('rain')

    expect(load).toHaveBeenCalledTimes(1)
    expect(decode).toHaveBeenCalledTimes(1)
    expect(player.isPlaying()).toBe(true)
  })

  it('closes and resets on dispose', async () => {
    const ctx = new FakeAudioContext('suspended')
    const player = createAmbientPlayer({ factory: () => ctx as never })

    await player.play('white')
    await player.dispose()

    expect(ctx.close).toHaveBeenCalledTimes(1)
    expect(player.isPlaying()).toBe(false)
  })
})

describe('ambient player after an iOS audio interruption', () => {
  it('treats interrupted and suspended as resumable, running and closed as not', () => {
    expect(isResumableState('interrupted')).toBe(true)
    expect(isResumableState('suspended')).toBe(true)
    expect(isResumableState('running')).toBe(false)
    expect(isResumableState('closed')).toBe(false)
  })

  it('reports state changes and resumes the same voice without rebuilding it', async () => {
    const ctx = new FakeAudioContext('running')
    const player = createAmbientPlayer({ factory: () => ctx as never })
    const states: string[] = []
    player.onStateChange(state => states.push(state))

    await player.play('white')
    const sources = ctx.bufferSources.length
    ctx.setState('interrupted')
    expect(states).toEqual(['interrupted'])

    await expect(player.resume()).resolves.toBe(true)
    expect(ctx.resume).toHaveBeenCalledTimes(1)
    expect(player.currentId()).toBe('white')
    expect(ctx.bufferSources.length).toBe(sources)
  })

  it('reports false when the browser will not resume without a gesture', async () => {
    const ctx = new FakeAudioContext('running')
    ctx.resume = vi.fn(async () => undefined)
    const player = createAmbientPlayer({ factory: () => ctx as never })
    await player.play('rain')
    ctx.setState('interrupted')
    await expect(player.resume()).resolves.toBe(false)
  })

  it('plays again from an interrupted context once resumed', async () => {
    const ctx = new FakeAudioContext('interrupted')
    const player = createAmbientPlayer({ factory: () => ctx as never })
    await expect(player.play('white')).resolves.toBe(true)
    expect(ctx.resume).toHaveBeenCalledTimes(1)
    expect(player.isPlaying()).toBe(true)
  })

  it('stops notifying after unsubscribe, and resume is a no-op without a context', async () => {
    const ctx = new FakeAudioContext('running')
    const player = createAmbientPlayer({ factory: () => ctx as never })
    await expect(player.resume()).resolves.toBe(true)
    const listener = vi.fn()
    const unsubscribe = player.onStateChange(listener)
    await player.play('white')
    unsubscribe()
    ctx.setState('suspended')
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('a sound that comes in slowly', () => {
  it('rises from silence while the one before goes out, and goes out from where it had got to', async () => {
    const context = new FakeAudioContext('running')
    const player = createAmbientPlayer({ factory: () => context as never })
    await player.play('white')
    const before = context.gains.at(-1)!.gain
    await player.play('pink', 4)
    const voice = context.gains.at(-1)!.gain
    expect(voice.setValueAtTime).toHaveBeenLastCalledWith(0.0001, 0)
    expect(voice.linearRampToValueAtTime).toHaveBeenLastCalledWith(0.6, 4)
    expect(before.linearRampToValueAtTime).toHaveBeenLastCalledWith(0.0001, 4)
    context.currentTime = 1
    await player.fadeOutAndStop(4)
    expect(voice.setValueAtTime.mock.lastCall![0]).toBeCloseTo(0.15)
    expect(voice.linearRampToValueAtTime).toHaveBeenLastCalledWith(0.0001, 5)
  })

  it('begins at a lower volume of its own, while the one before goes out as loud as it was', async () => {
    const context = new FakeAudioContext('running')
    const player = createAmbientPlayer({ factory: () => context as never })
    player.setVolume(0.9)
    await player.play('white')
    const [master] = context.gains
    const before = context.gains.at(-1)!.gain
    await player.play('pink', 4, 0.3)
    const [own, , voice] = context.gains.slice(3)
    expect(own!.gain.value).toBe(0.3)
    expect(voice!.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0.6, 4)
    expect(before.setValueAtTime.mock.lastCall![0]).toBeCloseTo(0.6)
    expect(before.linearRampToValueAtTime).toHaveBeenLastCalledWith(0.0001, 4)
    // Louder meanwhile, for the new one alone; quiet at once, for both.
    player.setVolume(1)
    expect([master!.gain.value, own!.gain.value]).toEqual([0.9, 1])
    player.setVolume(0.5, true)
    expect([master!.gain.value, own!.gain.value]).toEqual([0.9, 0.5])
    player.setVolume(0.2)
    expect([master!.gain.value, own!.gain.value]).toEqual([0.2, 0.2])
  })

  it('begins at its volume at once after silence, also while the volume is still on its way there', async () => {
    const context = new FakeAudioContext('running')
    const player = createAmbientPlayer({ factory: () => context as never })
    await player.play('white')
    await player.stop()
    context.currentTime = 1
    player.setVolume(0.3)
    await player.play('pink', 0, 0.3)
    const master = context.gains[0]!.gain
    expect(master.cancelScheduledValues).toHaveBeenLastCalledWith(1)
    expect(master.setValueAtTime).toHaveBeenLastCalledWith(0.3, 1)
  })

  it('begins at the volume that somebody chose while its recording was loading', async () => {
    const context = new FakeAudioContext('running')
    let loaded!: (bytes: ArrayBuffer) => void
    const player = createAmbientPlayer({ factory: () => context as never, assetUrlFor: () => '/rain.m4a', loadArrayBuffer: () => new Promise(done => { loaded = done }) })
    const plays = player.play('rain', 0, 0.9)
    await vi.waitFor(() => expect(loaded).toBeDefined())
    player.setVolume(0.1)
    loaded(new ArrayBuffer(8))
    await plays
    expect(context.gains[0]!.gain.value).toBe(0.1)
  })
})

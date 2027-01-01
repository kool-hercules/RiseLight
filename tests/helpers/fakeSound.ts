import { vi } from 'vitest'

/** Web Audio that only remembers what was asked of it. */
export class FakeContext {
  static allowed = true
  static all: FakeContext[] = []
  state = 'suspended'
  sampleRate = 100
  /** What the iPad's own microphone gives. 0: it is dead. */
  static microphone = 1e-4
  get currentTime() { return this.state === 'running' ? performance.now() / 1_000 : 0 }
  destination = { to: 'speaker' }
  /** What reaches the speaker now. */
  playing = new Set<object>()
  constructor() { FakeContext.all.push(this) }
  resume = vi.fn(async () => { if (FakeContext.allowed) this.state = 'running'; else await new Promise(() => undefined) })
  suspend = vi.fn(async () => { this.state = 'suspended' })
  close = vi.fn(async () => { this.state = 'closed' })
  private node = (more: object = {}) => {
    const { playing, destination } = this
    const param = () => ({ value: 0, setTargetAtTime: vi.fn() })
    return Object.assign({
      gain: param(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
      connect(to: object) { if (to === destination) playing.add(this); else Object.assign(to, { from: this }) },
      disconnect() { playing.delete(this) }
    }, more)
  }
  createGain = () => this.node()
  createDynamicsCompressor = () => this.node()
  createWaveShaper = () => this.node()
  createMediaStreamSource = vi.fn((_stream: unknown) => this.node())
  createAnalyser = () => this.node({ getFloatTimeDomainData: (into: Float32Array) => { into.fill(FakeContext.microphone) } })
  /** Of the last buffer that was made. */
  private samples = new Float32Array(0)
  createBuffer = (_channels: number, length: number) => {
    this.samples = new Float32Array(length)
    return { getChannelData: () => this.samples }
  }
  createBufferSource = () => this.node({ start: vi.fn() })
  createMediaStreamDestination = () => {
    const { samples } = this
    const node = this.node({ stream: { getAudioTracks: () => [track] } })
    // By what it gives just now.
    const track = { get hiss() { return samples.some(sample => sample !== 0) && ((node as { from?: { gain: { value: number } } }).from?.gain.value ?? 0) > 0 }, stop: vi.fn() }
    return node
  }
}

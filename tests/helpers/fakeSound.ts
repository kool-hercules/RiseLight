import { vi } from 'vitest'

/** Web Audio that only remembers what was asked of it. */
export class FakeContext {
  static allowed = true
  static all: FakeContext[] = []
  state = 'suspended'
  sampleRate = 100
  currentTime = 0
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
      connect(to: unknown) { if (to === destination) playing.add(this) },
      disconnect() { playing.delete(this) }
    }, more)
  }
  createGain = () => this.node()
  createDynamicsCompressor = () => this.node()
  createWaveShaper = () => this.node()
  createMediaStreamSource = () => this.node()
  /** Of the last buffer that was made. */
  private samples = new Float32Array(0)
  createBuffer = (_channels: number, length: number) => {
    this.samples = new Float32Array(length)
    return { getChannelData: () => this.samples }
  }
  createBufferSource = () => this.node({ start: vi.fn() })
  createMediaStreamDestination = () => this.node({ stream: { getAudioTracks: () => [{ hiss: this.samples.some(sample => sample !== 0), stop: vi.fn() }] } })
}

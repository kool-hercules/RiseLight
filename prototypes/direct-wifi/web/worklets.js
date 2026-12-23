// Test sound that carries its own clock: every 40 ms has its own pitch (64 of
// them, then again from the start). The listener reads the pitches back, so it
// can tell which moments of the nursery were never heard, not just whether
// something is audible.
const SLOT_MS = 40
const SLOTS = 64
const pitch = slot => 600 + slot * 60

registerProcessor('nursery-source', class extends AudioWorkletProcessor {
  constructor() {
    super()
    this.kind = 'tone'
    this.phase = 0
    this.port.onmessage = ({ data }) => { this.kind = data }
  }
  process(_, [[channel]]) {
    const slot = Math.floor(Date.now() / SLOT_MS) % SLOTS
    const step = 2 * Math.PI * pitch(slot) / sampleRate
    for (let i = 0; i < channel.length; i++) {
      this.phase = (this.phase + step) % (2 * Math.PI)
      // quiet: a noise floor near -76 dBFS, what a silent room measured on an iPad.
      channel[i] = this.kind === 'tone' ? 0.25 * Math.sin(this.phase) : this.kind === 'quiet' ? (Math.random() - 0.5) * 0.00055 : 0
    }
    return true
  }
})

registerProcessor('listener', class extends AudioWorkletProcessor {
  constructor() {
    super()
    this.window = new Float32Array(1024)
    this.filled = 0
  }
  process([[channel]]) {
    if (channel) this.window.set(channel, this.filled)
    else this.window.fill(0, this.filled, this.filled + 128)
    this.filled += 128
    if (this.filled < 1024) return true
    let energy = 0
    for (const x of this.window) energy += x * x
    let best = -1
    let most = 0
    for (let slot = 0; slot < SLOTS && energy > 0.01; slot++) {
      const k = 2 * Math.cos(2 * Math.PI * pitch(slot) / sampleRate)
      let a = 0
      let b = 0
      for (const x of this.window) { const c = x + k * a - b; b = a; a = c }
      const power = a * a + b * b - k * a * b
      if (power > most) { most = power; best = slot }
    }
    // Share of the energy in that one pitch; a clean tone is about 1.
    const purity = energy ? most / (energy * 512) : 0
    this.port.postMessage({ at: Date.now(), slot: purity > 0.35 ? best : -1, rms: Math.sqrt(energy / 1024) })
    this.window.copyWithin(0, 512)
    this.filled = 512
    return true
  }
})

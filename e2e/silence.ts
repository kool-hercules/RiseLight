import type { Page } from '@playwright/test'

/**
 * Tests make no sound on the computer they run on. Playwright mutes Chromium,
 * but not WebKit. What a page would play is measured just before the speaker,
 * so a test can still tell that it rings (loudness).
 */
export const silence = (page: Page): Promise<unknown> => page.addInitScript(() => {
  const own = window as unknown as { loudness?: () => number }
  if (own.loudness || typeof AudioDestinationNode === 'undefined') return
  const connect = AudioNode.prototype.connect as (this: AudioNode, ...to: unknown[]) => unknown
  const meters = new Map<BaseAudioContext, AnalyserNode>()
  const meterOf = (context: BaseAudioContext): AnalyserNode => {
    let meter = meters.get(context)
    if (!meter) {
      meter = context.createAnalyser()
      meter.fftSize = 32_768
      const off = context.createGain()
      off.gain.value = 0
      connect.call(meter, off)
      connect.call(off, context.destination)
      meters.set(context, meter)
    }
    return meter
  }
  AudioNode.prototype.connect = function (this: AudioNode, ...to: unknown[]) {
    const [target] = to
    if (!(target instanceof AudioDestinationNode) || target.context instanceof OfflineAudioContext) return connect.apply(this, to)
    connect.call(this, meterOf(target.context))
    return target
  } as AudioNode['connect']
  // The ring may also play a sound of its own through a media element.
  const play = HTMLMediaElement.prototype.play
  const volume = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume')!
  HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
    if (this instanceof HTMLAudioElement && !Object.hasOwn(this, 'volume')) {
      let wanted = this.volume
      volume.set!.call(this, 0)
      Object.defineProperty(this, 'volume', { get: () => wanted, set: value => { wanted = value } })
    }
    return play.call(this)
  }
  own.loudness = () => Math.max(0, ...[...meters].filter(([context]) => context.state === 'running').map(([, meter]) => {
    const samples = new Float32Array(meter.fftSize)
    meter.getFloatTimeDomainData(samples)
    return samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0)
  }))
})

/** The ring pauses for a second in each of its rounds, which take 1.6 s. */
const ROUND_MS = 1_600

/**
 * How loud the page gets in one whole round of the ring: 0 is nothing at all.
 * One look covers the 0.7 s before it, so looks 0.2 s apart miss nothing.
 */
export const loudness = async (page: Page): Promise<number> => {
  let most = 0
  for (const from = Date.now(); Date.now() - from < ROUND_MS; await new Promise(done => setTimeout(done, 200))) {
    most = Math.max(most, await page.evaluate(() => (window as unknown as { loudness: () => number }).loudness()))
  }
  return most
}

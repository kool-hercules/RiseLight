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
  own.loudness = () => Math.max(0, ...[...meters].filter(([context]) => context.state === 'running').map(([, meter]) => {
    const samples = new Float32Array(meter.fftSize)
    meter.getFloatTimeDomainData(samples)
    return samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0)
  }))
})

/** How loud the page has been for the last 0.7 seconds: 0 is nothing at all. */
export const loudness = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { loudness: () => number }).loudness())

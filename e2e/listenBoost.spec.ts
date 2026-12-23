import { expect, test } from '@playwright/test'
import { buildSync } from 'esbuild'
import { join } from 'node:path'

// Renders the parent's listening-boost chain in a real browser (offline, so
// it is deterministic): a quiet -49 dBFS sound (the loudest a measured iPad
// nursery reached at the parent), a full-scale "cry", then quiet again.
const bundle = buildSync({
  entryPoints: [join(process.cwd(), 'utils/listenBoost.ts')],
  bundle: true,
  format: 'iife',
  globalName: 'ListenBoost',
  write: false,
  logLevel: 'silent'
}).outputFiles[0].text

type Measured = Record<string, { quiet: number; cryPeak: number; quietAfter: number }>

test('the boost lifts quiet sound by level and never clips a full-scale cry', async ({ page }) => {
  await page.setContent('<!doctype html><title>boost</title>')
  await page.addScriptTag({ content: bundle })
  const measured = await page.evaluate(async (): Promise<Measured> => {
    const lib = (window as unknown as { ListenBoost: typeof import('../utils/listenBoost') }).ListenBoost
    const rate = 48_000
    const seconds = 3.5
    const results: Measured = {}
    for (const boost of lib.LISTEN_BOOSTS) {
      const context = new OfflineAudioContext(1, rate * seconds, rate)
      const buffer = context.createBuffer(1, rate * seconds, rate)
      const samples = buffer.getChannelData(0)
      for (let index = 0; index < samples.length; index++) {
        const time = index / rate
        const amplitude = time >= 1 && time < 1.5 ? 1 : 10 ** (-49 / 20)
        samples[index] = amplitude * Math.sin(2 * Math.PI * 440 * time)
      }
      const source = context.createBufferSource()
      source.buffer = buffer
      const chain = lib.createBoostChain(context, boost, false)
      source.connect(chain.input)
      chain.output.connect(context.destination)
      source.start()
      const output = (await context.startRendering()).getChannelData(0)
      const peak = (from: number, to: number): number => {
        let highest = 0
        for (let index = Math.floor(from * rate); index < Math.floor(to * rate); index++) highest = Math.max(highest, Math.abs(output[index]))
        return highest
      }
      const dB = (value: number): number => 20 * Math.log10(value)
      results[boost] = { quiet: dB(peak(0.5, 1)), cryPeak: peak(1, 1.5), quietAfter: dB(peak(3.4, 3.5)) }
    }
    return results
  })

  // Each level is about 12 dB louder for quiet sound.
  expect(measured.loud.quiet - measured.normal.quiet).toBeCloseTo(12, 0)
  expect(measured.louder.quiet - measured.loud.quiet).toBeCloseTo(12, 0)
  // Max: the quiet nursery is now loud (the leveller trims the very top).
  expect(measured.max.quiet).toBeGreaterThan(-12)
  for (const [boost, level] of Object.entries(measured)) {
    // Never at or past full scale, at any level.
    expect(level.cryPeak, boost).toBeLessThan(0.96)
    // Quiet sound comes back to its level within 2 s of the cry (no lasting duck).
    expect(Math.abs(level.quietAfter - level.quiet), boost).toBeLessThan(1)
  }
})

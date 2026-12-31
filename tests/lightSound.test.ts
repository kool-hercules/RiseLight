// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { effectScope, ref } from 'vue'

// The iPhone app must know that a light sound or the chime plays, or it could
// give the phone's sound back in the middle of it.

const app = vi.hoisted(() => ({ calls: [] as string[] }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'ios', isNativePlatform: () => true, isPluginAvailable: () => true },
  registerPlugin: () => ({ setLightSound: async ({ playing }: { playing: boolean }) => { app.calls.push(playing ? 'plays' : 'over') } })
}))
vi.mock('../utils/chime', () => ({ CHIME_MS: 1_800, createChimePlayer: () => ({ prime: async () => true, play: async () => { app.calls.push('chime'); return true }, isPrimed: () => true, dispose: async () => undefined }) }))
vi.mock('../utils/ambient', async original => ({
  ...await original<typeof import('../utils/ambient')>(),
  createAmbientPlayer: () => {
    let on = false
    return {
      play: async () => { app.calls.push('sound'); on = true; return true }, stop: async () => { on = false }, fadeOutAndStop: async () => { on = false },
      isPlaying: () => on, setVolume: () => undefined, onStateChange: () => undefined, prime: async () => true, resume: async () => true, currentId: () => null, readAudio: () => false, sampleRate: () => 48_000
    }
  }
}))

import { useAmbient } from '../composables/useAmbient'
import { useChime } from '../composables/useChime'

beforeEach(() => { vi.useFakeTimers(); app.calls.length = 0 })
afterEach(() => { vi.useRealTimers() })

it('tells the app before a light sound starts, and once its fade is over', async () => {
  const scope = effectScope()
  const ambient = scope.run(() => useAmbient())!
  ambient.setSleepTimer(1)
  await ambient.selectSound('rain')
  expect(app.calls).toEqual(['plays', 'sound'])
  await vi.advanceTimersByTimeAsync(60_000 + 20_000)
  expect(app.calls).toEqual(['plays', 'sound'])
  await vi.advanceTimersByTimeAsync(6_000)
  expect(app.calls).toEqual(['plays', 'sound', 'over'])
  // One after the other: never over in between.
  await ambient.selectSound('rain')
  ambient.stopPlayback()
  await ambient.selectSound('rain')
  await vi.advanceTimersByTimeAsync(5_000)
  expect(app.calls.slice(3)).toEqual(['plays', 'sound', 'sound'])
  ambient.stopPlayback()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(app.calls.at(-1)).toBe('over')
  scope.stop()
})

it('tells it of the chime, until its last note has faded', async () => {
  const scope = effectScope()
  const chime = scope.run(() => useChime(ref(true)))!
  await chime.play()
  expect(app.calls).toEqual(['plays', 'chime'])
  await vi.advanceTimersByTimeAsync(1_000)
  expect(app.calls).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(app.calls.at(-1)).toBe('over')
  scope.stop()
})

it('tells the app, as a page loads, that whatever the page before it played is over', async () => {
  vi.resetModules()
  const { forgetLastPagesSound, noteLightSound } = await import('../utils/lightSound')
  forgetLastPagesSound()
  expect(app.calls).toEqual(['over'])
  // Never against a sound of its own.
  noteLightSound('ambient', true)
  forgetLastPagesSound()
  expect(app.calls).toEqual(['over', 'plays'])
})

it('does so on every page', () => {
  expect(readFileSync('plugins/lightSound.client.ts', 'utf8')).toContain('forgetLastPagesSound()')
})

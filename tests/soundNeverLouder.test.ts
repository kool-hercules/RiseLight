// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { computed, defineComponent, ref } from 'vue'
import type { AmbientSoundId, LightState, Settings } from '../types'

// Whatever parents at the iPad, parents with a phone and the plan do, and
// however fast: what is heard never gets louder than the volume that counts. It
// may only still be as loud as it was. With the real player, whose gains a
// made-up AudioContext works out as a browser does.

type Happening = { at: number; to: number; how: 'set' | 'ramp' | 'glide'; tau: number }
const now = () => Date.now() / 1_000

class Param {
  private happenings: Happening[] = []
  constructor(private first = 1) {}
  private add(happening: Happening) {
    this.happenings.push(happening)
    this.happenings.sort((a, b) => a.at - b.at)
  }
  setValueAtTime(to: number, at: number) { this.add({ at, to, how: 'set', tau: 0 }) }
  linearRampToValueAtTime(to: number, at: number) { this.add({ at, to, how: 'ramp', tau: 0 }) }
  setTargetAtTime(to: number, at: number, tau: number) { this.add({ at, to, how: 'glide', tau }) }
  cancelScheduledValues(from: number) { this.happenings = this.happenings.filter(({ at }) => at < from) }
  get(time: number): number {
    let value = this.first
    let from = 0
    let glide: Happening | null = null
    const glided = (until: number) => glide ? glide.to + (value - glide.to) * Math.exp(-(until - glide.at) / glide.tau) : value
    for (const next of this.happenings) {
      if (next.how === 'ramp' && next.at > time) return value + (next.to - value) * (time - from) / (next.at - from)
      if (next.at > time) break
      value = next.how === 'glide' ? glided(next.at) : next.to
      glide = next.how === 'glide' ? next : null
      from = next.at
    }
    return glided(time)
  }
}
class Part {
  to: Part[] = []
  connect(part: Part) { this.to.push(part) }
  /** How much of what goes in here is heard. */
  heard(time: number): number { return this.to.reduce((sum, part) => sum + part.heard(time), 0) }
}
class Gain extends Part {
  gain = new Param()
  override heard(time: number) { return this.gain.get(time) * super.heard(time) }
}
class Loudspeaker extends Part {
  override heard() { return 1 }
}
class Source extends Part {
  ends = Infinity
  start() {}
  stop(at = now()) { this.ends = at }
}
let sources: Source[] = []
class Context {
  state = 'running'
  sampleRate = 100
  destination = new Loudspeaker()
  get currentTime() { return now() }
  addEventListener() {}
  async resume() {}
  createGain() { return new Gain() }
  createBuffer(_channels: number, length: number) { return { getChannelData: () => new Float32Array(length) } }
  createBufferSource() {
    const source = new Source()
    sources.push(source)
    return source
  }
}
/** All that sounds now together, as a volume. The three noises are equally loud. */
const SOUNDS: AmbientSoundId[] = ['white', 'pink', 'brown']
const heard = () => {
  sources = sources.filter(({ ends }) => ends > now())
  return sources.reduce((sum, source) => sum + source.heard(now()), 0) / .6 * 100
}

/** Of 100. Each change from a phone on the way down holds the volume up by half a point at most. */
const SLACK = 1.5

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

const room = async (seed: number) => {
  let state = seed
  const random = () => {
    state = (state + 0x6D2B79F5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const one = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!
  vi.setSystemTime(new Date(2026, 9, 16, 21))
  vi.resetModules()
  vi.stubGlobal('AudioContext', Context)
  Object.assign(window, { AudioContext: Context })
  sources = []
  window.localStorage.clear()
  const change: Partial<Settings> = { ambientSound: 'white', ambientVolume: one([10, 30, 50, 100]), sleepTimerMinutes: 0 }
  localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: change }))
  const { useSettings } = await import('../composables/useSettings')
  const { useAmbient } = await import('../composables/useAmbient')
  const { useRemoteSound } = await import('../composables/useRemoteSound')
  const { useRoutineAudio } = await import('../composables/useRoutineAudio')
  const { settings } = useSettings()
  const light = ref<LightState>('night')
  const ambient = useAmbient()
  let phone!: ReturnType<typeof useRemoteSound>
  const page = mount(defineComponent({ setup: () => {
    const audio = useRoutineAudio({ currentState: light, settings, isArmed: ref(true), chime: { prime: async () => true, play: async () => true }, ambient })
    phone = useRemoteSound({ ambient, settings, currentTime: computed(() => new Date()), override: ref(null), decided: audio.phoneDecided })
    return () => null
  } }))

  const did: string[] = []
  const act = (): { slider?: true } => {
    const volume = ambient.volume.value
    const [what, go, slider] = one<[string, () => unknown, true?]>([
      ...SOUNDS.map(id => [`iPad plays ${id}`, () => ambient.selectSound(id)] as [string, () => unknown]),
      ['iPad stops', () => ambient.stopSound()],
      ...[0, 5, 40, 100].map(to => [`iPad slides to ${to}`, () => ambient.setVolume(to), true] as [string, () => unknown, true]),
      ...SOUNDS.map(id => [`phone plays ${id}`, () => phone.change({ play: id })] as [string, () => unknown]),
      ['phone stops', () => phone.change({ play: null })],
      ...[-10, -5, 5, 10, 10, 10].map(by => [`phone ${by}`, () => phone.change({ volume: Math.min(100, Math.max(0, Math.round(volume + by))) })] as [string, () => unknown]),
      ['plan: morning', () => { light.value = 'awake' }],
      ['plan: day', () => { light.value = 'inactive' }],
      ['plan: story time', () => { light.value = 'bedtime' }],
      ['plan: night', () => { light.value = 'night' }],
      ['sleep timer', () => ambient.setSleepTimer(.01)],
      ['no sleep timer', () => ambient.setSleepTimer(0)]
    ])
    did.push(what)
    void go()
    return { slider }
  }
  return { ambient, act, did, one, random, close: () => page.unmount() }
}

it('is never louder than the volume that counts, or than it was, whatever anybody does', async () => {
  let loudest = 0
  for (let seed = 1; seed <= 50; seed++) {
    const { ambient, act, did, one, random, close } = await room(seed)
    await vi.advanceTimersByTimeAsync(one([0, 100, 5_000]))
    let before = heard()
    // The volume that counts, or that a phone's way down to it still passes.
    let most = ambient.volume.value
    // Whoever turns it down at the iPad hears that at once.
    let slid: { to: number; by: number } | null = null
    for (let n = 0; n < 40; n++) {
      // Several at once, too, and a phone's finger that goes on tapping.
      most = Math.max(most, ambient.volume.value)
      const { slider } = act()
      if (slider) slid = { to: ambient.volume.value, by: now() + .2 }
      const wait = one([0, 30, 200, 1_000, 3_000, 9_000]) * (.5 + random())
      for (let waited = 0; waited < wait;) {
        const step = Math.min(wait - waited, waited < 300 ? 10 : 100)
        await vi.advanceTimersByTimeAsync(step)
        waited += step
        const loud = heard()
        const counts = ambient.volume.value
        if (slid && now() >= slid.by) {
          most = slid.to
          slid = null
        }
        most = Math.max(counts, most - 5 * step / 1_000)
        const story = () => `seed ${seed}: ${did.slice(-8).join(', ')}; ${Math.round(waited)} ms later`
        expect(loud, story()).toBeLessThanOrEqual(Math.max(before, most) + SLACK)
        before = loud
        // What nobody hears is there at once.
        if (!sources.length) most = counts
        loudest = Math.max(loudest, loud)
      }
    }
    // Nothing of this one reaches the next.
    await vi.advanceTimersByTimeAsync(1_000)
    close()
    vi.clearAllTimers()
  }
  // It did play.
  expect(loudest).toBeGreaterThan(90)
}, 60_000)

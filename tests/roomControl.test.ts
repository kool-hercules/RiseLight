import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createControlAccess, FRESH_MS } from '../utils/roomControl/access'
import { colorsFor } from '../utils/roomControl/lightColors'
import { decodeControl, encodeControl, readCameraChange, readLightChange, type CameraNow, readRoom, readSoundChange, type LightChange, type LightNow, type Refusal, type RoomSays, type SoundNow } from '../utils/roomControl/messages'
import { createRoomControl, type ControlledPart, type PhoneLine } from '../utils/roomControl/nursery'
import { ANSWER_LIMIT_MS, CAMERA_LIMIT_MS, createRoomRemote } from '../utils/roomControl/phone'
import { createDefaultSettings } from '../utils/settings'

// Both ends of changing a room from a phone, with the real messages between them.

let clock = 0
const now = () => clock
const settled = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve() }

const iPad = (sound?: ControlledPart<SoundNow>, camera?: ControlledPart<CameraNow>) => {
  const light: LightNow = { phase: 'night', level: 20, color: '#ffe6c7', colors: ['#ffe6c7', '#ffb347'], next: null }
  const made: LightChange[] = []
  const pad = {
    light, made, on: true,
    refuses: null as Refusal | null,
    ask: vi.fn(async (): Promise<string[]> => ['mom', 'dad']),
    phone: (device: string, line = device) => {
      const wire = { up: true, hears: true, carries: true, held: [] as RoomSays[] }
      const own: PhoneLine = { id: line, device, say: message => {
        if (!wire.up) return false
        if (wire.hears) remote.heard(decodeControl(encodeControl(message)))
        else wire.held.push(message)
        return true
      } }
      const remote = createRoomRemote({ now, say: message => {
        if (!wire.up) return false
        if (wire.carries) control.heard(own, decodeControl(encodeControl(message)))
        return true
      } })
      return { remote, wire, own }
    }
  }
  const access = createControlAccess(() => pad.ask(), now)
  const control = createRoomControl({ access, now, on: () => pad.on, parts: { ...(sound && { sound }), ...(camera && { camera }), light: {
    now: () => ({ ...light }),
    change: set => {
      const change = readLightChange(set)
      if (!change) return 'value'
      if (pad.refuses) return pad.refuses
      made.push(change)
      if (change.level !== undefined) light.level = change.level
      if (change.color) light.color = change.color
      if (change.on === false) Object.assign(light, { phase: 'inactive', level: null, color: null, colors: [] })
      return null
    }
  } } })
  return { ...pad, pad, control }
}
const watching = async (room: ReturnType<typeof iPad>, device: string) => {
  const phone = room.phone(device)
  phone.remote.use(true, true)
  await settled()
  return phone
}

beforeEach(() => {
  clock = 100_000
  // Half an hour from when every iPad asks our server.
  vi.setSystemTime(new Date('2027-01-01T20:30:30Z'))
})
afterEach(() => { vi.useRealTimers() })

describe('a phone and an iPad', () => {
  it('show what the iPad says, and a change only once it is made', async () => {
    const room = iPad()
    const { remote, wire } = await watching(room, 'mom')
    expect(remote.state.value).toBe('ready')
    expect(remote.room.value?.light.level).toBe(20)
    wire.hears = false
    remote.change('light', { level: 25 })
    await settled()
    expect(room.light.level).toBe(25)
    expect(remote.room.value?.light.level).toBe(20)
    expect(remote.changing.value).toEqual({ light: { level: 25 } })
    for (const message of wire.held) remote.heard(message)
    expect(remote.room.value?.light.level).toBe(25)
    expect(remote.changing.value).toEqual({})
  })

  it('go on in small steps to the last thing that was asked for', async () => {
    const room = iPad()
    const { remote } = await watching(room, 'mom')
    for (let tap = 0; tap < 5; tap++) remote.change('light', { level: remote.step('light', 5)! })
    await settled()
    expect(room.light.level).toBe(45)
    let before = 20
    for (const { level } of room.made) { expect(Math.abs(level! - before)).toBeLessThanOrEqual(10); before = level! }
  })

  it('end in one state on both phones when two parents change it at once', async () => {
    const room = iPad()
    const [mom, dad] = [await watching(room, 'mom'), await watching(room, 'dad')]
    mom.remote.change('light', { level: 30 })
    dad.remote.change('light', { on: false })
    await settled()
    expect(room.made).toEqual([{ level: 30 }])
    expect(mom.remote.room.value).toEqual(dad.remote.room.value)
    expect(mom.remote.problem.value).toBeNull()
    expect(dad.remote.problem.value).toEqual({ part: 'light', why: 'changed' })
    expect(dad.remote.changing.value).toEqual({})
    dad.remote.change('light', { on: false })
    await settled()
    expect(mom.remote.room.value?.light.phase).toBe('inactive')
    expect(mom.remote.room.value).toEqual(dad.remote.room.value)
  })

  it('tell every phone what the plan or somebody at the iPad changed', async () => {
    const room = iPad()
    const { remote } = await watching(room, 'mom')
    room.light.level = 60
    room.control.changed()
    expect(remote.room.value?.light.level).toBe(60)
  })

  it('go back and say so when the iPad refuses, or never answers', async () => {
    const room = iPad()
    const { remote, wire } = await watching(room, 'mom')
    room.pad.refuses = 'failed'
    remote.change('light', { level: 25 })
    await settled()
    expect([remote.problem.value?.why, remote.room.value?.light.level, remote.changing.value]).toEqual(['failed', 20, {}])
    wire.carries = false
    remote.change('light', { level: 25 })
    expect(remote.problem.value).toBeNull()
    clock += ANSWER_LIMIT_MS + 1
    remote.look()
    expect([remote.problem.value?.why, remote.state.value, remote.changing.value]).toEqual(['no-answer', 'waiting', {}])
    wire.carries = true
    clock += 3_000
    remote.look()
    await settled()
    expect(remote.state.value).toBe('ready')
  })

  it('drop what was asked for when the connection is lost, and never send it later', async () => {
    const room = iPad()
    const { remote, wire } = await watching(room, 'mom')
    wire.carries = false
    remote.change('light', { level: 25 })
    remote.use(true, false)
    expect([remote.problem.value?.why, remote.state.value]).toEqual(['lost', 'waiting'])
    wire.carries = true
    remote.use(true, true)
    await settled()
    expect(remote.state.value).toBe('ready')
    expect(room.made).toEqual([])
  })

  it('believe nothing older than what is known, and nothing that is long ago', async () => {
    const room = iPad()
    const { remote, wire } = await watching(room, 'mom')
    const old = { type: 'control', now: structuredClone(remote.room.value!) }
    room.light.level = 40
    room.control.changed()
    remote.heard(old)
    expect(remote.room.value?.light.level).toBe(40)
    wire.carries = false
    clock += 26_000
    remote.look()
    expect(remote.state.value).toBe('waiting')
  })

  it.each([['at once', true], ['soon, if the new way isn’t open yet', false]])('agree again after the phone moved to another way: %s', async (_, open) => {
    const room = iPad()
    const { remote, wire } = await watching(room, 'dad')
    wire.up = false
    room.light.level = 45
    room.control.changed()
    wire.up = open
    remote.moved()
    wire.up = true
    for (let second = 0; second < (open ? 0 : 3); second++) { clock += 1_000; remote.look() }
    await settled()
    expect(remote.room.value?.light.level).toBe(45)
  })

  it('take an iPad whose page was loaded again as new', async () => {
    const room = iPad()
    const { remote } = await watching(room, 'mom')
    for (let time = 0; time < 5; time++) { room.light.level!++; room.control.changed() }
    remote.heard({ type: 'control', now: { epoch: 'new', seq: 1, light: { ...room.light, level: 10, rev: 1 } } })
    expect(remote.room.value?.light.level).toBe(10)
    remote.change('light', { level: 15 })
    await settled()
    expect(remote.problem.value).toEqual({ part: 'light', why: 'changed' })
  })

  it('say so when the iPad’s page is from before this, but not while it isn’t there', async () => {
    const room = iPad()
    const { remote, wire } = room.phone('mom')
    wire.up = false
    remote.use(true, true)
    for (let second = 0; second < 60; second++) { clock += 1_000; remote.look() }
    expect(remote.state.value).toBe('waiting')
    wire.up = true
    wire.carries = false
    for (let second = 0; second < 20; second++) { clock += 1_000; remote.look() }
    expect(remote.state.value).toBe('old')
  })

  it('exchange nothing where our server doesn’t offer it', async () => {
    const say = vi.fn(() => true)
    const remote = createRoomRemote({ say, now })
    remote.use(false, true)
    remote.look()
    remote.change('light', { on: false })
    expect(say).not.toHaveBeenCalled()
    expect(remote.state.value).toBe('none')
  })
})

describe('the iPad', () => {
  const hear = async (room: ReturnType<typeof iPad>, device: string, message: unknown) => {
    const said: RoomSays[] = []
    room.control.heard({ id: device, device, say: reply => { said.push(reply); return true } }, message)
    await settled()
    return said
  }
  const state = async (room: ReturnType<typeof iPad>) => {
    const [answer] = await hear(room, 'mom', { type: 'control', ask: 'state' })
    return (answer as { now: { epoch: string; light: { rev: number } } }).now
  }
  const change = async (room: ReturnType<typeof iPad>, device: string, set: unknown, more: object = {}) => {
    const { epoch, light } = await state(room)
    return hear(room, device, { type: 'control', id: 'x', epoch, rev: light.rev, part: 'light', set, ...more })
  }

  it('obeys no device our server doesn’t name, whatever it says of itself', async () => {
    const room = iPad()
    expect(await change(room, 'sitter', { on: false }, { device: 'mom', role: 'owner' })).toEqual([{ type: 'control', refused: 'access', id: 'x' }])
    expect(await hear(room, 'sitter', { type: 'control', ask: 'state' })).toEqual([{ type: 'control', refused: 'access' }])
    expect(room.made).toEqual([])
  })

  it('looks for a second camera only once a phone that may change the room says something', async () => {
    const asked = vi.fn()
    const light: LightNow = { phase: 'night', level: 20, color: null, colors: [], next: null }
    const control = createRoomControl({ now, on: () => true, access: createControlAccess(async () => ['mom'], now), parts: {
      light: { now: () => light, change: () => null }, camera: { now: () => ({ facing: 'user', can: false }), change: () => null, asked }
    } })
    control.changed()
    control.heard({ id: 'sitter', device: 'sitter', say: () => true }, { type: 'control', ask: 'state' })
    await settled()
    expect(asked).not.toHaveBeenCalled()
    control.heard({ id: 'mom', device: 'mom', say: () => true }, { type: 'control', ask: 'state' })
    await settled()
    expect(asked).toHaveBeenCalledOnce()
  })

  it('stops obeying a phone within minutes of our server leaving it out', async () => {
    const room = iPad()
    await change(room, 'dad', { level: 25 })
    room.pad.ask.mockResolvedValue(['mom'])
    clock += FRESH_MS + 1
    expect(await change(room, 'dad', { level: 30 })).toEqual([{ type: 'control', refused: 'access', id: 'x' }])
    expect(room.made).toHaveLength(1)
  })

  it('without internet obeys nobody after 5 minutes, and with no list at all nobody', async () => {
    const room = iPad()
    await state(room)
    room.pad.ask.mockRejectedValue(new Error('offline'))
    clock += 5 * 60_000
    await change(room, 'mom', { level: 25 })
    expect(room.made).toHaveLength(1)
    clock += 1
    expect(await change(room, 'mom', { level: 30 })).toEqual([{ type: 'control', refused: 'unsure', id: 'x' }])
    clock += 12 * 60 * 60_000
    expect(await hear(room, 'mom', { type: 'control', ask: 'state' })).toEqual([{ type: 'control', refused: 'unsure' }])
    expect(room.made).toHaveLength(1)
    room.pad.ask.mockResolvedValue(['mom'])
    clock += 2_000
    await change(room, 'mom', { level: 30 })
    expect(room.made).toHaveLength(2)
    const fresh = iPad()
    fresh.pad.ask.mockRejectedValue(new Error('offline'))
    expect(await hear(fresh, 'mom', { type: 'control', ask: 'state' })).toEqual([{ type: 'control', refused: 'unsure' }])
  })

  it('makes no change meant for the page before it was loaded again', async () => {
    const room = iPad()
    expect(await change(room, 'mom', { level: 25 }, { epoch: 'before' })).toMatchObject([{ answer: { id: 'x', refused: 'changed' } }])
    expect(room.made).toEqual([])
  })

  it('obeys nobody once it was itself removed', async () => {
    const room = iPad()
    await state(room)
    room.pad.ask.mockRejectedValue(Object.assign(new Error('no'), { status: 401 }))
    clock += FRESH_MS + 1
    const said = await hear(room, 'mom', { type: 'control', id: 'x', epoch: 'e', rev: 1, part: 'light', set: { on: false } })
    expect(said).toEqual([{ type: 'control', refused: 'access', id: 'x' }])
  })

  it('asks our server who may look at the moment every iPad asks it, and not at a time of its own', async () => {
    vi.setSystemTime(new Date('2027-01-01T20:10:00Z'))
    const room = iPad()
    const later = async (minutes: number) => {
      clock += minutes * 60_000
      vi.setSystemTime(Date.now() + minutes * 60_000)
      await state(room)
      return room.pad.ask.mock.calls.length
    }
    expect(await later(0)).toBe(1)
    // 20:59, 21:00 and 21:01; then 22:00 and 22:01.
    expect([await later(49), await later(1), await later(1), await later(59), await later(1)]).toEqual([1, 1, 2, 2, 3])
  })

  it('doesn’t ask our server for every message', async () => {
    const room = iPad()
    for (let time = 0; time < 50; time++) await state(room)
    for (let time = 0; time < 20; time++) await hear(room, 'stranger', { type: 'control', ask: 'state' })
    expect(room.pad.ask).toHaveBeenCalledTimes(1)
  })

  it.each([[{}], [null], [[]], ['on'], [{ on: 1 }], [{ level: '30' }], [{ level: 101 }], [{ level: -1 }], [{ level: 22.5 }], [{ level: NaN }], [{ color: 'red' }], [{ color: '#fff' }], [{ on: true, level: 30 }], [{ level: 30, more: 1 }]])('makes no change of %j', async set => {
    const room = iPad()
    expect(await change(room, 'mom', set)).toMatchObject([{ answer: { id: 'x', refused: 'value' } }])
    expect(room.made).toEqual([])
  })

  it.each(['constructor', 'toString', '__proto__', 'sound'])('knows no part called %s', async part => {
    expect(await change(iPad(), 'mom', { on: false }, { part })).toMatchObject([{ answer: { refused: 'value' } }])
  })

  it.each([[null], [7], ['hello'], [{ type: 'here' }], [{ type: 'control' }], [{ type: 'control', id: 'x'.repeat(100), epoch: 'e', rev: 1, part: 'light', set: {} }]])('says nothing to %j', async message => {
    expect(await hear(iPad(), 'mom', message)).toEqual([])
  })

  it('makes only so many changes in a short time', async () => {
    const room = iPad()
    for (let time = 0; time < 40; time++) await change(room, 'mom', { level: 20 + time % 2 })
    expect(room.made).toHaveLength(30)
    clock += 10_001
    await change(room, 'mom', { level: 25 })
    expect(room.made).toHaveLength(31)
  })

  it('says and does nothing once monitoring is switched off', async () => {
    const room = iPad()
    await state(room)
    room.pad.on = false
    expect(await hear(room, 'mom', { type: 'control', ask: 'state' })).toEqual([])
  })
})

it('a phone takes only a state it can show', () => {
  const light = { rev: 1, phase: 'night', level: 20, color: '#ffe6c7', colors: [], next: null }
  const at = (change: object) => readRoom({ type: 'control', now: { epoch: 'e', seq: 1, light: { ...light, ...change } } })
  expect(at({})).not.toBeNull()
  for (const wrong of [{ phase: 'party' }, { level: 200 }, { color: 'url(x)' }, { colors: ['red'] }, { next: 'soon' }, { rev: -1 }]) expect(at(wrong)).toBeNull()
  expect(readRoom({ type: 'control', now: { epoch: 'e', seq: 1, light }, answer: { id: 'x', refused: 'a word from later' } })).toMatchObject({ answer: { refused: 'failed' } })
})

it('a phone may choose no colour that would say it is okay to get up', () => {
  const { colors } = createDefaultSettings()
  expect(colorsFor('night', colors.night, colors)).toEqual(['#ffe6c7', '#ffb347', '#e5484d'])
  expect(colorsFor('night', colors.night, { ...colors, awake: '#FFB040' })).not.toContain('#ffb347')
  for (const state of ['inactive', 'wake', 'awake'] as const) expect(colorsFor(state, colors.wake, colors)).toEqual([])
})

describe('sound beside the light', () => {
  const both = async () => {
    const sound: SoundNow = { playing: null, usual: 'rain', volume: 50, sounds: ['rain', 'fan'], next: null }
    const room = iPad({ now: () => ({ ...sound }), change: set => {
      const next = readSoundChange(set)
      if (!next) return 'value'
      if (next.play === 'fan') return 'tap'
      Object.assign(sound, next.play === undefined ? next : { playing: next.play })
      return null
    } })
    return { room, sound, mom: await watching(room, 'mom'), dad: await watching(room, 'dad') }
  }

  it('is changed on its own: a light changed meanwhile is no reason to refuse', async () => {
    const { room, sound, mom, dad } = await both()
    dad.wire.hears = false
    mom.remote.change('light', { level: 25 })
    await settled()
    dad.wire.hears = true
    dad.remote.change('sound', { play: 'rain' })
    await settled()
    expect([room.light.level, sound.playing]).toEqual([25, 'rain'])
    expect(mom.remote.room.value).toEqual(dad.remote.room.value)
    expect(dad.remote.problem.value).toBeNull()
  })

  it('goes there by steps of ten at most, and a refusal leaves the light’s change alone', async () => {
    const { room, sound, mom } = await both()
    mom.remote.change('sound', { volume: 75 })
    await settled()
    expect(sound.volume).toBe(75)
    mom.remote.change('sound', { play: 'fan' })
    mom.remote.change('light', { level: 30 })
    await settled()
    expect(room.light.level).toBe(30)
    expect(mom.remote.problem.value).toEqual({ part: 'sound', why: 'tap' })
  })

  it('isn’t there for a phone whose iPad can’t yet', async () => {
    const { remote } = await watching(iPad(), 'mom')
    expect(remote.room.value?.sound).toBeUndefined()
    remote.change('sound', { play: null })
    expect(remote.problem.value).toEqual({ part: 'sound', why: 'not-now' })
  })
})

describe('the camera, which takes its time', () => {
  const slow = async () => {
    const camera: CameraNow = { facing: 'user', can: true }
    let finish = (_refused: Refusal | null): void => undefined
    const room = iPad(undefined, { now: () => ({ ...camera }), change: set => new Promise(resolve => {
      const { facing } = readCameraChange(set)!
      finish = refused => { if (!refused) camera.facing = facing; resolve(refused) }
    }) })
    return { room, mom: await watching(room, 'mom'), dad: await watching(room, 'dad'), finish: async (refused: Refusal | null) => { finish(refused); await settled() } }
  }

  it('shows the old one until the new one is there, and holds up neither the light nor the answers', async () => {
    const { room, mom, dad, finish } = await slow()
    mom.remote.change('camera', { facing: 'environment' })
    await settled()
    for (let second = 0; second < 30; second++) { clock += 1_000; mom.remote.look(); dad.remote.look(); await settled() }
    expect([mom.remote.state.value, mom.remote.problem.value]).toEqual(['ready', null])
    expect(mom.remote.changing.value).toEqual({ camera: { facing: 'environment' } })
    dad.remote.change('light', { level: 25 })
    await settled()
    expect([room.light.level, dad.remote.room.value?.light.level, dad.remote.room.value?.camera?.facing]).toEqual([25, 25, 'user'])
    await finish(null)
    expect([mom, dad].map(({ remote }) => remote.room.value?.camera?.facing)).toEqual(['environment', 'environment'])
    expect(mom.remote.changing.value).toEqual({})
  })

  it('says when it didn’t work, or never answered', async () => {
    const { mom, finish } = await slow()
    mom.remote.change('camera', { facing: 'environment' })
    await settled()
    await finish('failed')
    expect(mom.remote.problem.value).toEqual({ part: 'camera', why: 'failed' })
    expect(mom.remote.room.value?.camera?.facing).toBe('user')
    mom.remote.change('camera', { facing: 'environment' })
    await settled()
    clock += CAMERA_LIMIT_MS + 1
    mom.remote.look()
    expect(mom.remote.problem.value).toEqual({ part: 'camera', why: 'no-answer' })
  })

  it('takes nothing but the two sides', () => {
    for (const set of [null, {}, { facing: 'left' }, { facing: 'user', deviceId: 'x' }]) expect(readCameraChange(set)).toBeNull()
  })
})

import { newUuid } from '../uuid'
import type { ControlAccess } from './access'
import { readPhone, type CameraNow, type LightNow, type Part, type Refusal, type RoomNow, type RoomSays, type SoundNow } from './messages'

// The iPad's side: it alone decides. It asks our server who may, checks every
// value, makes one change at a time, and then tells every phone how the room is.

/** One phone, on one connection. The connection says which device it is, not the phone. */
export interface PhoneLine {
  /** Of the connection. */
  id: string
  device: string
  /** False once the connection is gone. */
  say(message: RoomSays): boolean
}

export interface ControlledPart<Now> {
  now(): Now
  /** A phone that may change the room has said something. */
  asked?(): void
  /** Null once it is done; otherwise nothing was changed. */
  change(set: unknown): Refusal | null | Promise<Refusal | null>
}

/** A phone asks how the room is every 15 s while it shows it. */
const FORGET_AFTER_MS = 60_000
/** Changes one device may make in ten seconds. */
const MOST_CHANGES = 30
const COUNTED_MS = 10_000

export const createRoomControl = (options: {
  access: ControlAccess
  parts: { light: ControlledPart<LightNow>; sound?: ControlledPart<SoundNow>; camera?: ControlledPart<CameraNow> }
  /** Monitoring is on. */
  on: () => boolean
  now?: () => number
}) => {
  const now = options.now ?? (() => performance.now())
  const epoch = newUuid()
  const lines = new Map<string, { line: PhoneLine; at: number }>()
  const made = new Map<string, number[]>()
  const revs = { light: 0, sound: 0, camera: 0 }
  const said = { light: '', sound: '', camera: '' }
  let seq = 0

  const look = (): { state: RoomNow; changed: boolean } => {
    const light = options.parts.light.now()
    const sound = options.parts.sound?.now()
    const camera = options.parts.camera?.now()
    let changed = false
    for (const [part, now] of Object.entries({ light, sound, camera }) as [Part, unknown][]) {
      const next = JSON.stringify(now) ?? ''
      if (next === said[part]) continue
      said[part] = next
      revs[part]++
      changed = true
    }
    if (changed) seq++
    return { state: { epoch, seq, light: { ...light, rev: revs.light }, ...(sound && { sound: { ...sound, rev: revs.sound } }), ...(camera && { camera: { ...camera, rev: revs.camera } }) }, changed }
  }

  const tellOthers = (state: RoomNow, except?: string): void => {
    for (const [id, { line, at }] of [...lines]) {
      if (now() - at > FORGET_AFTER_MS || (id !== except && !line.say({ type: 'control', now: state }))) lines.delete(id)
    }
  }
  /** Something here may have changed, by the plan or by somebody at the iPad. */
  const changed = (): void => {
    const { state, changed: different } = look()
    if (different) tellOthers(state)
  }

  const tooMany = (device: string): boolean => {
    const recent = (made.get(device) ?? []).filter(at => now() - at < COUNTED_MS)
    if (recent.length < MOST_CHANGES) recent.push(now())
    else return true
    made.set(device, recent)
    return false
  }

  const answer = async (line: PhoneLine, message: NonNullable<ReturnType<typeof readPhone>>): Promise<void> => {
    if (!options.on()) return
    const may = await options.access.may(line.device, !message.ask)
    if (!options.on()) return
    if (!may) {
      lines.delete(line.id)
      line.say({ type: 'control', refused: may === null ? 'unsure' : 'access', ...(!message.ask && { id: message.id }) })
      return
    }
    lines.set(line.id, { line, at: now() })
    for (const part of Object.values(options.parts)) part.asked?.()
    // The plan may have moved on since anybody looked.
    changed()
    if (message.ask) {
      line.say({ type: 'control', now: look().state })
      return
    }
    const refused = await (async (): Promise<Refusal | null> => {
      const part = Object.hasOwn(options.parts, message.part) ? options.parts[message.part as Part] : null
      if (!part) return 'value'
      if (tooMany(line.device)) return 'busy'
      // Two phones at once: the second one hasn't seen what the first one did.
      if (message.epoch !== epoch || message.rev !== revs[message.part as Part]) return 'changed'
      try {
        return await part.change(message.set)
      } catch {
        return 'failed'
      }
    })()
    const { state, changed: different } = look()
    line.say({ type: 'control', now: state, answer: { id: message.id, ...(refused && { refused }) } })
    if (different) tellOthers(state, line.id)
  }

  // One after the other for each part: a camera takes seconds, and the light needn't wait for it.
  const queues = new Map<string, Promise<unknown>>()
  let waiting = 0
  return {
    /** What a phone said, as it came in. */
    heard: (line: PhoneLine, message: unknown): void => {
      const read = readPhone(message)
      if (!read) return
      // How the room is can be told at once, also while a camera is changed.
      if (read.ask) return void answer(line, read).catch(() => undefined)
      if (waiting >= 50) return
      waiting++
      const part = Object.hasOwn(options.parts, read.part) ? read.part : ''
      queues.set(part, (queues.get(part) ?? Promise.resolve()).then(() => answer(line, read)).catch(() => undefined).finally(() => { waiting-- }))
    },
    changed
  }
}
export type RoomControl = ReturnType<typeof createRoomControl>

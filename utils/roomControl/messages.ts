import type { AmbientSoundId, LightState } from '../../types'
import { isRecord } from '../settings'

// What a parent's phone and a nursery iPad say to each other about the room's
// light, sound and camera, on the connection that brings the picture: the direct one's data
// channel, or LiveKit's. Nothing of it is stored on a server. An iPad's page
// from before this ignores it, and a phone from before this never asks.

/** LiveKit's name for these messages. */
export const CONTROL_TOPIC = 'riselight-control'

/** A phone may change the brightness by this much at a time, so that no slip of a finger lights up the room. */
export const LEVEL_STEP = 5
export const MOST_AT_ONCE = 10
/** Darker than this is what Off is for. */
export const LOWEST_LEVEL = 5

export interface LightNow {
  /** Which part of the plan it shows; 'inactive' is off. */
  phase: LightState
  /** Of 100. Null while a phone can't change it. */
  level: number | null
  color: string | null
  /** What a phone may choose. Empty while it can't. */
  colors: string[]
  /** When the plan changes it next (for a light that is off, when it comes on), if it does. */
  next: number | null
}
export interface SoundNow {
  playing: AmbientSoundId | null
  /** The one saved on the iPad, which the plan plays. */
  usual: AmbientSoundId | null
  /** Of 100. */
  volume: number
  /** All that it can play. */
  sounds: AmbientSoundId[]
  /** What ends or begins by itself next. */
  next: { at: number; what: 'starts' | 'stops' } | null
}
/** `play: null` stops it. */
export interface SoundChange { play?: AmbientSoundId | null; volume?: number }
/** The front camera, on the screen's side, or the back one. */
export type Facing = 'user' | 'environment'
/** `can`: there is another one to change to. */
export interface CameraNow { facing: Facing | null; can: boolean }
export interface CameraChange { facing: Facing }
export interface LightChange { on?: boolean; level?: number; color?: string }

/** `rev` goes up with every change, whoever makes it. A phone names the one it saw. */
export interface RoomNow {
  /** New with every load of the iPad's page: numbers from before mean nothing then. */
  epoch: string
  /** Of all that this page has said: what comes late is older. */
  seq: number
  light: LightNow & { rev: number }
  /** Absent from a page that can't yet. */
  sound?: SoundNow & { rev: number }
  camera?: CameraNow & { rev: number }
}
export interface Changes { light: LightChange; sound: SoundChange; camera: CameraChange }
export type Part = keyof Changes

/**
 * Why a change was not made. `changed`: somebody else was first. `access`: this
 * phone may not. `unsure`: whether it may couldn't be found out. `tap`: the iPad's
 * browser plays nothing, or opens no other camera, before somebody touches it.
 */
export const REFUSALS = ['changed', 'access', 'unsure', 'value', 'not-now', 'busy', 'failed', 'tap'] as const
export type Refusal = typeof REFUSALS[number]

export type PhoneSays =
  | { type: 'control'; ask: 'state' }
  | { type: 'control'; id: string; epoch: string; rev: number; part: Part; set: Changes[Part] }
export type RoomSays =
  | { type: 'control'; now: RoomNow; answer?: { id: string; refused?: Refusal } }
  /** To a phone that isn't told how the room is. */
  | { type: 'control'; refused: 'access' | 'unsure'; id?: string }

const HEX = /^#[0-9a-f]{6}$/
const PHASES: readonly unknown[] = ['inactive', 'bedtime', 'night', 'wake', 'awake'] satisfies LightState[]
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 64
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const isLevel = (value: unknown): value is number => isCount(value) && value <= 100
/** Of a sound. One this page doesn't know has no name to show, and is left out. */
const isName = (value: unknown): value is AmbientSoundId => typeof value === 'string' && /^[a-z]{1,20}$/.test(value)
const isColor = (value: unknown): value is string => typeof value === 'string' && HEX.test(value)

/** Exactly one thing at a time, and nothing unknown beside it. */
export const readLightChange = (value: unknown): LightChange | null => {
  if (!isRecord(value) || Object.keys(value).length !== 1) return null
  const { on, level, color } = value
  if (typeof on === 'boolean') return { on }
  if (isLevel(level)) return { level }
  return isColor(color) ? { color } : null
}

export const readSoundChange = (value: unknown): SoundChange | null => {
  if (!isRecord(value) || Object.keys(value).length !== 1) return null
  const { play, volume } = value
  if (play === null || isName(play)) return { play }
  return isLevel(volume) ? { volume } : null
}

const isFacing = (value: unknown): value is Facing => value === 'user' || value === 'environment'
export const readCameraChange = (value: unknown): CameraChange | null =>
  isRecord(value) && Object.keys(value).length === 1 && isFacing(value.facing) ? { facing: value.facing } : null

/** What a phone said, or null for anything else. `set` is still unchecked. */
export const readPhone = (value: unknown): { ask: true } | { ask: false; id: string; epoch: string; rev: number; part: string; set: unknown } | null => {
  if (!isRecord(value) || value.type !== 'control') return null
  if (value.ask === 'state') return { ask: true }
  const { id, epoch, rev, part, set } = value
  return isId(id) && isId(epoch) && isCount(rev) && typeof part === 'string' ? { ask: false, id, epoch, rev, part, set } : null
}

const readLight = (value: unknown): RoomNow['light'] | null => {
  if (!isRecord(value)) return null
  const { rev, phase, level, color, colors, next } = value
  if (!isCount(rev) || !PHASES.includes(phase) || !(level === null || isLevel(level)) || !(color === null || isColor(color)) ||
    !Array.isArray(colors) || !colors.every(isColor) || !(next === null || isCount(next))) return null
  return { rev, phase: phase as LightState, level, color, colors: colors.slice(0, 8), next }
}

const readSound = (value: unknown): NonNullable<RoomNow['sound']> | null => {
  if (!isRecord(value)) return null
  const { rev, playing, usual, volume, sounds, next } = value
  if (!isCount(rev) || !(playing === null || isName(playing)) || !(usual === null || isName(usual)) || !isLevel(volume) || !Array.isArray(sounds) || !sounds.every(isName)) return null
  const known = isRecord(next) && isCount(next.at) && (next.what === 'starts' || next.what === 'stops') ? { at: next.at, what: next.what as 'starts' | 'stops' } : null
  return { rev, playing, usual, volume, sounds: sounds.slice(0, 20), next: known }
}

const readCamera = (value: unknown): NonNullable<RoomNow['camera']> | null => {
  if (!isRecord(value)) return null
  const { rev, facing, can } = value
  return isCount(rev) && (facing === null || isFacing(facing)) && typeof can === 'boolean' ? { rev, facing, can } : null
}

export const readRoom = (value: unknown): RoomSays | null => {
  if (!isRecord(value) || value.type !== 'control') return null
  if (value.refused === 'access' || value.refused === 'unsure') return { type: 'control', refused: value.refused, ...(isId(value.id) && { id: value.id }) }
  if (!isRecord(value.now)) return null
  const { epoch, seq } = value.now
  const light = readLight(value.now.light)
  const sound = readSound(value.now.sound)
  const camera = readCamera(value.now.camera)
  if (!isId(epoch) || !isCount(seq) || !light) return null
  const answer = isRecord(value.answer) && isId(value.answer.id) ? value.answer : null
  // A word this phone doesn't know still means no.
  const refused = answer?.refused === undefined ? undefined : REFUSALS.find(known => known === answer.refused) ?? 'failed'
  return { type: 'control', now: { epoch, seq, light, ...(sound && { sound }), ...(camera && { camera }) }, ...(answer && { answer: { id: answer.id as string, ...(refused && { refused }) } }) }
}

export const encodeControl = (message: PhoneSays | RoomSays): Uint8Array<ArrayBuffer> => new TextEncoder().encode(JSON.stringify(message)) as Uint8Array<ArrayBuffer>
export const decodeControl = (payload: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(payload))
  } catch {
    return null
  }
}

/** The role our server wrote into a LiveKit participant's token. Null if it can't be read. */
export const roleOf = (participant: { metadata?: string } | undefined): string | null => {
  try {
    const { role } = JSON.parse(participant?.metadata ?? '') as { role?: unknown }
    return typeof role === 'string' ? role : null
  } catch {
    return null
  }
}

import { readonly, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { NurseryChoice } from './useNurseries'
import { usesNativeMonitorAudio } from '../utils/nativeMonitorAudio'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from '../utils/safeStorage'

/**
 * THE SWITCH for watching two rooms in the apps. The iPhone app's native audio
 * gives each room an alarm of its own. The Android app has no native audio, so
 * nothing there would watch either room once the screen is off.
 */
export const TWO_ROOMS_IN_APPS: Readonly<Record<string, boolean>> = { ios: true, android: false }

export const twoRoomsAvailable = (): boolean => {
  const platform = Capacitor.getPlatform()
  if (platform === 'web') return true
  return TWO_ROOMS_IN_APPS[platform] === true && usesNativeMonitorAudio()
}

export const TWO_ROOMS_STORAGE_KEY = 'riselight-monitor-two-rooms-v1'

type Pair = readonly [NurseryChoice, NurseryChoice]

const isRoom = (value: unknown): value is NurseryChoice => {
  const room = value as Partial<NurseryChoice> | null
  return typeof room?.id === 'string' && typeof room.displayName === 'string'
}

const read = (deviceId: string): { on: boolean; rooms: Pair } | null => {
  try {
    const stored = JSON.parse(safeGetItem(getBrowserStorage(), TWO_ROOMS_STORAGE_KEY) ?? 'null')
    const [first, second] = Array.isArray(stored?.rooms) ? stored.rooms : []
    return stored?.deviceId === deviceId && isRoom(first) && isRoom(second) && first.id !== second.id
      ? { on: stored.on === true, rooms: [first, second] }
      : null
  } catch {
    return null
  }
}

const write = (deviceId: string, on: boolean, rooms: Pair): void => {
  safeSetItem(getBrowserStorage(), TWO_ROOMS_STORAGE_KEY, JSON.stringify({
    deviceId, on, rooms: rooms.map(({ id, displayName }) => ({ id, displayName }))
  }))
}

/** Which two rooms this phone shows together, if it does. Kept per pairing, across reloads. */
export const useTwoRooms = () => {
  /** The rooms on screen together; null while watching one. */
  const rooms = ref<Pair | null>(null)

  /** Back to two rooms, if that is how this phone was left. */
  const restore = (deviceId: string): boolean => {
    const stored = twoRoomsAvailable() ? read(deviceId) : null
    rooms.value = stored?.on ? stored.rooms : null
    return rooms.value !== null
  }

  /**
   * The room on screen stays while something comes from it (`currentOn`: the list
   * may be old) or it isn't known to be off. Next to it, rooms that are on come first; among those, the ones
   * last shown together, and then the family's order. False without two to show.
   */
  const start = (deviceId: string, currentId: string | null, list: readonly (NurseryChoice & { online?: boolean | null })[], currentOn = true): boolean => {
    if (!twoRoomsAvailable()) return false
    const last = read(deviceId)?.rooms.map(room => room.id) ?? []
    const rank = (room: (typeof list)[number]): number => room.id === currentId && (currentOn || room.online !== false) ? 0 : (room.online === false ? 4 : 0) + (last.includes(room.id) ? 1 : 2)
    const picked = [...list].sort((one, other) => rank(one) - rank(other)).slice(0, 2)
    // In the family's order, so a room keeps its place from one time to the next.
    const [first, second] = list.filter(room => picked.includes(room))
    if (!first || !second) return false
    rooms.value = [first, second]
    write(deviceId, true, rooms.value)
    return true
  }

  /** Puts another room in the place of `id`. The room next to it is left alone. */
  const replace = (deviceId: string, id: string, next: NurseryChoice): void => {
    if (!rooms.value || rooms.value.some(room => room.id === next.id)) return
    const [first, second] = rooms.value
    rooms.value = first.id === id ? [next, second] : [first, next]
    write(deviceId, true, rooms.value)
  }

  const stop = (deviceId: string): void => {
    if (rooms.value) write(deviceId, false, rooms.value)
    rooms.value = null
  }

  const forget = (): void => {
    rooms.value = null
    safeRemoveItem(getBrowserStorage(), TWO_ROOMS_STORAGE_KEY)
  }

  return { rooms: readonly(rooms), restore, start, replace, stop, forget }
}

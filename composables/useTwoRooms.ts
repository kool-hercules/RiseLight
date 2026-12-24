import { readonly, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { NurseryChoice } from './useNurseries'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from '../utils/safeStorage'

/**
 * THE SWITCH for watching two rooms in the iPhone and Android apps. The iPhone
 * app's native audio and drop alarm follow one room, so a second one on screen
 * would have no alarm. Turn it on in the change that makes them handle two.
 */
export const TWO_ROOMS_IN_APPS = false

export const twoRoomsAvailable = (): boolean => TWO_ROOMS_IN_APPS || Capacitor.getPlatform() === 'web'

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

  /** The room on screen and the one last shown next to it, or the first other. False without two to show. */
  const start = (deviceId: string, currentId: string | null, list: readonly NurseryChoice[]): boolean => {
    if (!twoRoomsAvailable()) return false
    const last = read(deviceId)?.rooms.map(room => room.id) ?? []
    const current = list.find(room => room.id === currentId) ?? list.find(room => last.includes(room.id)) ?? list[0]
    const others = list.filter(room => room !== current)
    const partner = others.find(room => last.includes(room.id)) ?? others[0]
    if (!current || !partner) return false
    // In the family's order, so a room keeps its place from one time to the next.
    const [first, second] = list.filter(room => room === current || room === partner)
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

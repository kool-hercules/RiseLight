import { reactive } from 'vue'

/**
 * Rooms the parent muted, by ID: one stays muted when it is opened again, on its
 * own or next to another. Not kept across reloads: a room silenced yesterday must
 * not look quiet today.
 */
export const mutedRooms = reactive(new Set<string>())
export const setRoomMuted = (id: string, muted: boolean): void => { if (muted) mutedRooms.add(id); else mutedRooms.delete(id) }

import type { DeviceCredential } from '../../types/monitor'
import type { NurseryChoice } from '../../composables/useNurseries'
import { getDirectGrant } from '../monitorApi'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from '../safeStorage'
import type { RoomSource, RoomSourceEvents } from '../roomSource'
import { createIdentity } from './grant'
import { createHomeSource, type HomeSourceEvents } from './homeSource'
import { openPhoneSignal } from './signal'
import { createTrust, type Trust } from './soundPath'

// Whether this phone may stream directly, and what it keeps between one
// connection to a room and the next.

export const DIRECT_STORAGE_KEY = 'riselight-monitor-direct-v1'

/**
 * Our server said, with the last media token, whether direct streaming is on
 * for this family. Kept, so the next visit can try direct before asking for a
 * token, which would wake the iPad's LiveKit connection for nothing.
 */
export const rememberDirect = (deviceId: string, on: boolean, home?: NurseryChoice): void => {
  const storage = getBrowserStorage()
  if (!on) {
    if (safeGetItem(storage, DIRECT_STORAGE_KEY) !== null) safeRemoveItem(storage, DIRECT_STORAGE_KEY)
    return
  }
  safeSetItem(storage, DIRECT_STORAGE_KEY, JSON.stringify({ deviceId, home: home ?? directRemembered(deviceId)?.home ?? null }))
}

/** Null if it is off. `home` is the room this phone opens when none is chosen, once known. */
export const directRemembered = (deviceId: string): { home: NurseryChoice | null } | null => {
  try {
    const stored = JSON.parse(safeGetItem(getBrowserStorage(), DIRECT_STORAGE_KEY) ?? 'null') as
      { deviceId?: unknown; home?: Partial<NurseryChoice> | null } | null
    if (stored?.deviceId !== deviceId) return null
    const { id, displayName } = stored.home ?? {}
    return { home: typeof id === 'string' && typeof displayName === 'string' ? { id, displayName } : null }
  } catch {
    return null
  }
}

interface RoomMemory {
  trust: Trust
  identity: ReturnType<typeof createIdentity>
}
const rooms = new Map<string, RoomMemory>()
const memoryOf = (credential: DeviceCredential, nurseryId: string): RoomMemory => {
  const key = `${credential.deviceId}/${nurseryId}`
  let memory = rooms.get(key)
  if (!memory) {
    memory = {
      trust: createTrust(),
      identity: createIdentity(fingerprint => getDirectGrant(credential, fingerprint, nurseryId))
    }
    rooms.set(key, memory)
  }
  return memory
}

/** A room that plays directly when it can. Null where that is impossible: use LiveKit. */
export const openHomeRoom = (options: {
  credential: DeviceCredential
  nurseryId: string
  pictureWanted: () => boolean
  /** Join LiveKit right away rather than wait for direct: its token is here already. */
  liveKitNow: boolean
  liveKit: (events: RoomSourceEvents) => Promise<RoomSource>
}, events: HomeSourceEvents): RoomSource | null => {
  if (typeof RTCPeerConnection === 'undefined' || !('generateCertificate' in RTCPeerConnection)) return null
  const signal = openPhoneSignal(options.credential, options.nurseryId)
  if (!signal) return null
  const { trust, identity } = memoryOf(options.credential, options.nurseryId)
  const source = createHomeSource({
    nurseryId: options.nurseryId,
    signal,
    identity: identity.get,
    trust,
    pictureWanted: options.pictureWanted,
    liveKitNow: options.liveKitNow,
    liveKit: options.liveKit,
    closed: signal.close
  }, events)
  return source
}

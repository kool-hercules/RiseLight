import type { DeviceCredential } from '../../types/monitor'
import type { NurseryChoice } from '../../composables/useNurseries'
import { getDirectGrant, type OpenTicket } from '../monitorApi'
import { usesNativeMonitorAudio } from '../nativeMonitorAudio'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from '../safeStorage'
import type { RoomSource, RoomSourceEvents } from '../roomSource'
import { createIdentity } from './grant'
import { createHomeSource, type HomeSourceEvents } from './homeSource'
import { openPhoneSignal } from './signal'
import { createTrust, type Trust } from './soundPath'

// Whether this phone may stream directly, and what it keeps between one
// connection to a room and the next.

export const DIRECT_STORAGE_KEY = 'riselight-monitor-direct-v1'
/** The iPhone app's. Its builds from before it streamed directly wrote the other one, which says nothing about the app. */
export const DIRECT_APP_STORAGE_KEY = 'riselight-monitor-direct-app-v1'
const storageKey = (): string => usesNativeMonitorAudio() ? DIRECT_APP_STORAGE_KEY : DIRECT_STORAGE_KEY

/**
 * Our server said, with the last media token, whether direct streaming is on
 * for this family. Kept, so the next visit can try direct before asking for a
 * token, which would wake the iPad's LiveKit connection for nothing.
 */
export const rememberDirect = (deviceId: string, on: boolean, home?: NurseryChoice, homeOnly = false): void => {
  const storage = getBrowserStorage()
  if (!on) {
    if (safeGetItem(storage, storageKey()) !== null) safeRemoveItem(storage, storageKey())
    return
  }
  const before = directRemembered(deviceId)
  safeSetItem(storage, storageKey(), JSON.stringify({ deviceId, home: home ?? before?.home ?? null, away: !homeOnly && (before?.away ?? false), ...(homeOnly && { homeOnly }) }))
}

/** Away from home, the next visit shouldn't wait for direct first. */
const rememberAway = (deviceId: string, away: boolean): void => {
  const before = directRemembered(deviceId)
  if (before && before.away !== away) safeSetItem(getBrowserStorage(), storageKey(), JSON.stringify({ deviceId, ...before, away }))
}

/**
 * Null if it is off. `home` is the room this phone opens when none is chosen,
 * once known. `away`: it last played through LiveKit. `homeOnly`: this family had no LiveKit.
 */
export const directRemembered = (deviceId: string): { home: NurseryChoice | null; away: boolean; homeOnly?: true } | null => {
  try {
    const stored = JSON.parse(safeGetItem(getBrowserStorage(), storageKey()) ?? 'null') as
      { deviceId?: unknown; home?: Partial<NurseryChoice> | null; away?: unknown; homeOnly?: unknown } | null
    if (stored?.deviceId !== deviceId) return null
    const { id, displayName } = stored.home ?? {}
    return { home: typeof id === 'string' && typeof displayName === 'string' ? { id, displayName } : null, away: stored.away === true, ...(stored.homeOnly === true && { homeOnly: true }) }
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
  detailWanted?: () => boolean
  /** Native audio plays the sound, and finds its own way (HomeSoundSource.swift). */
  pictureOnly?: boolean
  /** Join LiveKit right away rather than wait for direct: its token is here already, or direct didn't work last time. */
  liveKitNow: boolean
  /** As in HomeSourceOptions. */
  homeOnlyAt?: number
  playedBefore?: boolean
  nurseryOff?: () => boolean
  /** Whether this family has no LiveKit, as far as is known by now. */
  homeOnly?: () => boolean
  liveKit: (events: RoomSourceEvents) => Promise<RoomSource>
  /** Each ticket for the connection service, which also says what this family has. */
  ticket?: (ticket: OpenTicket) => void
  /** Our server turned this phone away from the room: whoever shows it finds out why. */
  refused: () => void
}, events: HomeSourceEvents): RoomSource | null => {
  if (typeof RTCPeerConnection === 'undefined' || !('generateCertificate' in RTCPeerConnection)) return null
  const { trust, identity } = memoryOf(options.credential, options.nurseryId)
  const signal = openPhoneSignal(options.credential, options.nurseryId, identity.with, identity.outdated, options.refused, options.ticket, options.homeOnly)
  const source = createHomeSource({
    nurseryId: options.nurseryId,
    signal,
    identity: identity.get,
    grant: accepted => accepted ? identity.accepted() : identity.outdated(),
    trust,
    pictureWanted: options.pictureWanted,
    detailWanted: options.detailWanted,
    pictureOnly: options.pictureOnly,
    liveKitNow: options.liveKitNow,
    homeOnlyAt: options.homeOnlyAt,
    playedBefore: options.playedBefore,
    nurseryOff: options.nurseryOff,
    liveKit: options.liveKit,
    playing: path => rememberAway(options.credential.deviceId, path === 'livekit'),
    off: () => rememberDirect(options.credential.deviceId, false),
    closed: signal.close
  }, events)
  return source
}

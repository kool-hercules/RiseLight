// A device can hold two LiveKit connections at once: the iOS parent app plays
// audio natively (`:audio`) while its web view shows video (`:video`). Each
// connection needs its own identity, or LiveKit would evict one for the other.
// Shared by the API (issuing tokens, presence) and the nursery (viewer count).

export const MEDIA_PURPOSES = ['audio', 'video'] as const
export type MediaPurpose = typeof MEDIA_PURPOSES[number]

export const isMediaPurpose = (value: unknown): value is MediaPurpose =>
  typeof value === 'string' && (MEDIA_PURPOSES as readonly string[]).includes(value)

export const mediaIdentity = (deviceId: string, purpose: MediaPurpose): string => `${deviceId}:${purpose}`

/** The device ID behind a LiveKit identity; identities from before purposes existed are bare device IDs. */
export const deviceIdFromIdentity = (identity: string): string => {
  const separator = identity.lastIndexOf(':')
  if (separator < 0) return identity
  return isMediaPurpose(identity.slice(separator + 1)) ? identity.slice(0, separator) : identity
}

/** How many distinct devices are behind a set of LiveKit identities. */
export const uniqueDeviceCount = (identities: Iterable<string>): number =>
  new Set(Array.from(identities, deviceIdFromIdentity)).size

// A device can hold two LiveKit connections at once: the iOS parent app plays
// audio natively (`:audio`) while its web view shows video (`:video`). Each
// connection needs its own identity, or LiveKit would evict one for the other.
// Shared by the API (issuing tokens, presence) and the nursery (viewer count).

export const MEDIA_PURPOSES = ['audio', 'video'] as const
export type MediaPurpose = typeof MEDIA_PURPOSES[number]

export const isMediaPurpose = (value: unknown): value is MediaPurpose =>
  typeof value === 'string' && (MEDIA_PURPOSES as readonly string[]).includes(value)

/** A phone's microphone, on a connection of its own while its parent talks to the room. It watches nothing. */
export const TALK_PURPOSE = 'talk'
export type TalkPurpose = typeof TALK_PURPOSE

export const mediaIdentity = (deviceId: string, purpose: MediaPurpose | TalkPurpose): string => `${deviceId}:${purpose}`

/** The device ID behind a LiveKit identity; identities from before purposes existed are bare device IDs. */
export const deviceIdFromIdentity = (identity: string): string => {
  const separator = identity.lastIndexOf(':')
  if (separator < 0) return identity
  const purpose = identity.slice(separator + 1)
  return isMediaPurpose(purpose) || purpose === TALK_PURPOSE ? identity.slice(0, separator) : identity
}

/** The device whose parent talks on this connection; null for any other connection. */
export const talkingDevice = (identity: string): string | null =>
  identity.endsWith(`:${TALK_PURPOSE}`) ? identity.slice(0, -TALK_PURPOSE.length - 1) : null

/** Whether a participant's metadata, which our server wrote into its token, says that it is a nursery iPad. */
export const isNurseryMetadata = (metadata: string | undefined): boolean => {
  try {
    return (JSON.parse(metadata ?? '') as { role?: unknown } | null)?.role === 'monitor'
  } catch {
    return false
  }
}

/** How many distinct devices are behind a set of LiveKit identities. */
export const uniqueDeviceCount = (identities: Iterable<string>): number =>
  new Set(Array.from(identities, deviceIdFromIdentity)).size

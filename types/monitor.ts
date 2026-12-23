export type MonitorDeviceRole = 'monitor' | 'owner' | 'viewer'
export type MonitorConnectionState = 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'error'

export interface DeviceCredential {
  deviceId: string
  secret: string
  role: MonitorDeviceRole
  monitorId: string
  householdId: string
  displayName: string
}

export interface FamilyDevice {
  id: string
  displayName: string
  role: MonitorDeviceRole
  lastSeenAt: string | null
  online: boolean
  current: boolean
  revokedAt: string | null
  /** Whether this device may revoke it. Absent from servers before family access. */
  canRevoke?: boolean
}

export interface PairingRequest {
  id: string
  displayName: string
  fingerprint: string
  status: 'pending' | 'approved' | 'rejected'
  createdAt: string
}

export interface PairingInvite {
  invite: string
  qrPayload: string
  /** Absolute expiry on the server's clock; only a fallback for the countdown. */
  expiresAt: string
  /** How long the invite lives from the moment the server created it (300). */
  expiresInSeconds?: number
}

export interface MediaTokenResponse {
  token: string
  wsUrl: string
  roomName: string
  role: MonitorDeviceRole
  purpose: 'audio' | 'video'
  /** The room this token opens. Absent from servers before multiple nurseries. */
  nursery?: { id: string; displayName: string }
  /** How many nurseries this device can watch. */
  nurseryCount?: number
}

export interface Nursery {
  id: string
  displayName: string
  /** Its camera device is in the room; null when that couldn't be checked. */
  online: boolean | null
}

export interface NurseryList {
  familyName: string
  /** The room a request that names none gets. */
  homeNurseryId: string
  canManage: boolean
  nurseries: Nursery[]
}

export interface MonitorBootstrapResponse {
  credential: DeviceCredential
  monitor: { id: string; displayName: string }
}

/** The API's 404 message for a nursery that is gone, or that this device may not watch. */
export const NURSERY_NOT_FOUND = 'That nursery is not available to this device'
export const NURSERY_NAME_TAKEN = 'Another nursery already has that name'

export interface NurseryClaimInvite {
  claim: string
  qrPayload: string
  expiresAt: string
  expiresInSeconds: number
}

/** What a nursery device sees: where it belongs now, and who wants to add it. */
export interface NurseryClaimState {
  householdId: string
  familyName: string
  nursery: Pick<Nursery, 'id' | 'displayName'>
  pending: {
    id: string
    nurseryName: string
    fingerprint: string
    /** It takes over an existing nursery of that name. */
    replaces: boolean
    familyName: string
    requestedBy: string
    /** Approved on this device, and waiting for that phone to confirm. */
    approvedHere: boolean
  } | null
}

/** What the phone that scanned a code gets back, to carry on where it left off. */
export interface NurseryClaimResume {
  request: {
    id: string
    nurseryName: string
    fingerprint: string
    replaces: boolean
    status: 'pending' | 'confirm'
  } | null
}

export type NurseryClaimDecision =
  | { status: 'approved'; nursery: Pick<Nursery, 'id' | 'displayName'> }
  | { status: 'confirm' | 'rejected' }

export interface NurseryClaimStatus {
  /** 'confirm': the nursery approved, and this phone has the last word. */
  status: 'pending' | 'confirm' | 'approved' | 'rejected' | 'expired'
}

export const CLAIM_HAS_PHONES =
  'Phones are already paired with this nursery device. Remove them here first, in Settings > People & invites, then try again.'
/** The same refusal, on the phone that is confirming. */
export const CLAIM_HAS_PHONES_THERE =
  'A phone has been paired with the new nursery device. On that device, open Settings > People & invites and remove it, then confirm here again.'
export const CLAIM_HAS_NURSERIES = 'This nursery device is already part of a family with other nurseries'

/** The API's 404 message when a revoke target is already revoked or not in the household. */
export const DEVICE_NOT_FOUND = 'Viewer device not found'

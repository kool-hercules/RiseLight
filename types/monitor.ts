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
}

export interface MonitorBootstrapResponse {
  credential: DeviceCredential
  monitor: { id: string; displayName: string }
}

/** The API's 404 message when a revoke target is already revoked or not in the household. */
export const DEVICE_NOT_FOUND = 'Viewer device not found'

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
  expiresAt: string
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

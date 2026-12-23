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
  // Whose device it is. Absent from servers before remote invites.
  memberId?: string
  memberName?: string
  /** Whether this device may remove the person, with every phone they have. */
  canRemoveMember?: boolean
  /** What this person may do; `role` above is what older clients understand. */
  accessRole?: MemberRole
  /** When a babysitter's access ends. */
  accessExpiresAt?: string | null
}

export type MemberRole = 'owner' | 'admin' | 'caregiver' | 'sitter'
/** Roles an invite can grant. Ownership is only ever transferred. */
export type InviteRole = Exclude<MemberRole, 'owner'>
export type InvitePurpose = 'nursery_pairing' | 'member' | 'device' | 'nursery_claim'

export interface PairingRequest {
  id: string
  displayName: string
  /** The in-person code, compared by eye. Never sent for remote requests: the approver types what the person reads out. */
  fingerprint?: string
  status: 'pending' | 'approved' | 'rejected'
  createdAt: string
  // The rest is absent from servers before remote invites, which only knew
  // the in-person pairing code.
  purpose?: InvitePurpose
  /** The role approving gives; null for the in-person code (decided at approval). */
  role?: MemberRole | null
  /** What the inviter called this person ("Grandma"). */
  label?: string | null
  invitedBy?: string | null
  /** For another phone: the person it would be added to. */
  memberName?: string | null
  accessExpiresAt?: string | null
  /** The nurseries they would see; null means all of them. */
  nurseryNames?: readonly string[] | null
  canDecide?: boolean
}

export type FamilyInviteStatus = 'active' | 'requested' | 'joined' | 'declined' | 'expired' | 'cancelled'

/** An invite sent from a phone, as its family sees it. Never carries the link or code. */
export interface FamilyInvite {
  id: string
  kind: 'member' | 'device'
  role: MemberRole | null
  label: string | null
  invitedBy: string | null
  createdAt: string
  expiresAt: string
  accessExpiresAt: string | null
  status: FamilyInviteStatus
  canCancel: boolean
}

/** GET /family-invites: what this person may do, and what is outstanding. */
export interface FamilyInvitesResponse {
  role: MemberRole
  accessExpiresAt: string | null
  invitableRoles: InviteRole[]
  canAddOwnDevice: boolean
  nurseries: { id: string; displayName: string }[]
  invites: FamilyInvite[]
  pending: PairingRequest[]
}

export type CreateFamilyInvite =
  | { kind: 'device' }
  | {
    kind: 'member'
    role: InviteRole
    label?: string
    /** Omitted or empty: every nursery. */
    nurseryIds?: string[]
    /** Required for a sitter, refused for anyone else. */
    accessExpiresAt?: string
    expiresInSeconds?: number
  }

/** The only response that carries the link and code; the server keeps hashes. */
export interface CreatedFamilyInvite {
  id: string
  kind: 'member' | 'device'
  link: string
  code: string
  expiresAt: string
}

/** Why an invitation can't be used. */
export type InviteProblem = 'expired' | 'used' | 'cancelled' | 'unavailable' | 'unknown'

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
/** The same, for removing a person. */
export const MEMBER_NOT_FOUND = 'Family member not found'

import type { NoticesReport } from '../utils/roomNotice/noticeReport'

export type MonitorDeviceRole = 'monitor' | 'owner' | 'viewer'
/** `asleep`: a nursery that is out of LiveKit while nobody watches, and comes when called. Also one that
 * is never in it (`homeOnly`), while its phones can reach it.
 * `switching`: the sound has stopped on one path and is being moved to the other (utils/direct).
 * `away`: a phone of a `homeOnly` family never got to this room from here, and has stopped trying. */
export type MonitorConnectionState = 'disabled' | 'connecting' | 'connected' | 'asleep' | 'away' | 'switching' | 'reconnecting' | 'offline' | 'error'

export interface DeviceCredential {
  deviceId: string
  secret: string
  role: MonitorDeviceRole
  monitorId: string
  householdId: string
  displayName: string
}

export interface FamilyDevice {
  /** The person's ID for `noDevice`; removing that ends their way back in. */
  id: string
  displayName: string
  role: MonitorDeviceRole
  lastSeenAt: string | null
  online: boolean
  current: boolean
  revokedAt: string | null
  /** Whether this device may revoke it. Absent from servers before family access. */
  canRevoke?: boolean
  /** When this device may revoke it, while it still has to wait for that (TOO_NEW). */
  removableFrom?: string
  /** Not a device: somebody who has none now, but can sign in with their account. */
  noDevice?: true
  /** How this device's person can sign in, if they connected an account. */
  signsInWith?: SignInProvider
  // Whose device it is. Absent from servers before remote invites.
  memberId?: string
  memberName?: string
  /** Whether this device may remove the person, with every phone they have. */
  canRemoveMember?: boolean
  /** When it may, while it still has to wait. */
  memberRemovableFrom?: string
  /** What this person may do; `role` above is what older clients understand. */
  accessRole?: MemberRole
  /** When a babysitter's access ends. */
  accessExpiresAt?: string | null
  /** The nurseries they may watch, when limited to some; empty once those were removed. Null means all. */
  nurseryNames?: readonly string[] | null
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
  /** The nurseries they would see; null means all of them, empty none. */
  nurseryNames?: readonly string[] | null
  canDecide?: boolean
  /** When this nursery device may approve it, while it still has to wait for that (TOO_NEW). */
  approvableFrom?: string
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

export interface MediaTokenResponse extends MediaAnswerBase {
  homeOnly?: undefined
  token: string
  wsUrl: string
  roomName: string
}

/** This family has no LiveKit: it watches on the home Wi-Fi alone, and there is no token. Only for clients of API level 3. */
export interface HomeOnlyResponse extends MediaAnswerBase {
  homeOnly: true
  nursery: { id: string; displayName: string }
  /** For an iPad that never had a phone, while there is no place for new families: nothing to connect to yet. */
  waitsForPhone?: true
}

/** What POST /media-token answers. */
export type MediaAnswer = MediaTokenResponse | HomeOnlyResponse

interface MediaAnswerBase {
  role: MonitorDeviceRole
  purpose: 'audio' | 'video' | 'talk'
  /** The room this token opens. Absent from servers before multiple nurseries. */
  nursery?: { id: string; displayName: string }
  /** How many nurseries this device can watch. */
  nurseryCount?: number
  /** Streaming directly on the home Wi-Fi is on for this family. Absent when it is off. */
  direct?: true
  /** The same for the iPhone app, which has a switch of its own. Only the app is told. */
  directInApp?: true
  /** This iPad may leave LiveKit while nobody watches. Absent when it may not. */
  idle?: true
  /** This iPad may send a sharper picture on the home Wi-Fi. Absent when it may not. */
  sharper?: true
  /** This iPad may tell phones of sound or movement while nobody watches: what they want between them. Absent when none does. */
  notices?: 'sound' | 'sound and movement'
  /** Alerts can be chosen on this phone. Only the iPhone app is told. */
  alerts?: true
  /** And how soon the iPad must ask again (utils/roomNotice/askChoices.ts). */
  noticesAskInMs?: number
  noticesUnknown?: true
  /** Parents of this family may talk to the room from their phones. Absent when that is off. */
  talk?: true
}

export interface Nursery {
  id: string
  displayName: string
  /** Its device is on and reachable now; null when that couldn't be checked. */
  online: boolean | null
  /** When its device last proved it was there. Absent from older servers. */
  lastSeenAt?: string | null
  /** What its device says about its camera and microphone; null when it doesn't say. */
  capture?: 'ready' | 'unsure' | 'ask' | 'blocked' | 'failed' | 'camera' | 'camera-blocked' | null
  /** It is out of LiveKit while nobody watches, and is called when somebody does. */
  asleep?: boolean
  /** It is still out of LiveKit, but on its way there. */
  returning?: boolean
  /** It has only just connected, and may not have said yet. */
  arriving?: boolean
  /** What its device says of alerts there. Absent where the family has none, or the device's page is from before them. */
  notices?: NoticesReport
  /** When this phone may remove it or replace its device, while it still has to wait for that (TOO_NEW). */
  removableFrom?: string
}

/** POST /nurseries/:id { identify } */
export interface IdentifiedNursery {
  shown: boolean
  /** Why not. 'unknown': it couldn't be checked. 'old': its page is from before this existed. */
  reason?: 'off' | 'unknown' | 'old'
}

export interface NurseryList {
  familyName: string
  /** The room a request that names none gets. Null when that one was removed or isn't theirs to watch. */
  homeNurseryId: string | null
  canManage: boolean
  /** This phone may change these rooms' light. Absent where it may not, or where that is off. */
  canControl?: true
  /** This family watches on the home Wi-Fi alone. Absent where it may use LiveKit. */
  homeOnly?: true
  /** Until this person's access runs out; null when it doesn't. Absent from older servers. */
  accessEndsInSeconds?: number | null
  /** This person's account, if they connected one and signing in is offered. */
  signsInWith?: SignInProvider
  /** There is something to show about accounts. Absent where signing in isn't set up. */
  accounts?: true
  /** Accounts connected lately, to this person or to someone they manage. Absent when there are none. */
  newConnections?: NewConnection[]
  /** Phones and nursery devices that joined, until this person has answered. Absent when there are none. */
  newAdditions?: NewAddition[]
  nurseries: Nursery[]
  /** Sent along with the next question, it may bring a PresenceUpdate. Absent from older servers. */
  pass?: string
}

/**
 * What can change about a room without anything being saved: how its iPad is.
 * A new field of that kind belongs here, and in NurseryPresence on the server.
 * Any other field of a room or of the list needs nothing: the page keeps it as
 * the last whole list had it, and whatever changes it calls familyChanges().
 */
export type PresenceField = 'online' | 'lastSeenAt' | 'capture' | 'asleep' | 'returning' | 'arriving' | 'notices'
/** GET /nurseries with a pass, while nothing else can have changed: only how the iPads are, by nursery ID. */
export interface PresenceUpdate extends Pick<NurseryList, 'accessEndsInSeconds' | 'pass'> {
  presence: Record<string, Pick<Nursery, PresenceField>>
}

export type SignInProvider = 'google' | 'apple'
/** Why the browser came back without having signed in. */
export type SignInProblem = 'cancelled' | 'expired' | 'failed'

/** A phone or nursery device joined the family, or the owner connected an account. For the owner and admins. */
export interface NewAddition {
  id: number
  kind: 'member_joined' | 'device_added' | 'device_signed_in' | 'entries_merged' | 'nursery_added' | 'nursery_replaced' | 'account_connected'
  at: string
  /** What the phone is called, or the room. */
  name: string | null
  /** Whose phone it is, or whose account. */
  person: string | null
  role: MemberRole | null
  /** With 'entries_merged': whose phone it was before. */
  was?: string
  provider: SignInProvider | null
  /** The phone, or the nursery, that let it in. Null if it signed in by itself, or that one is gone. */
  by: string | null
  /** It was let in on this device. */
  here: boolean
  /** It has no access any more. */
  gone: boolean
  /** The IDs of the `newConnections` that name it. Absent if none does. */
  listedIn?: readonly number[]
  /** What to remove it with: a phone's own ID, or a nursery's. Null if this person may not, or nothing is left to remove. */
  remove: { phone: string; /** The account of its person, which that disconnects too. */ disconnects?: SignInProvider } | { nursery: string } | null
}

/** "A Google account was connected to Sam." */
export interface NewConnection {
  id: number
  provider: SignInProvider
  at: string
  memberName: string
  /** It is the person this device belongs to. */
  you: boolean
  /** It was done on this device. */
  here: boolean
  /** False once it is disconnected, while somebody it let in still has access. */
  connected: boolean
  /** Whose devices came in through it, directly or let in by one that did, and still have access. */
  letIn: readonly LetIn[]
  /** Nursery devices that came in that way. Undoing leaves those that aren't chosen. */
  nurseries: readonly LetInNursery[]
  /** People of the family who got their role that way. Undoing leaves it. */
  roles: readonly RaisedRole[]
  /** What else was done that way. Undoing doesn't bring it back. */
  changes: readonly ConnectionChange[]
}
export interface LetInNursery {
  /** The device's, not the room's. */
  id: string
  name: string
  /** The room came with it. Otherwise it took the place of the device in a room the family had. */
  added: boolean
  removable: boolean
}
export interface RaisedRole { name: string; role: MemberRole }
export interface ConnectionChange {
  kind: 'member_removed' | 'device_revoked' | 'account_disconnected' | 'nursery_removed' | 'nursery_replaced' | 'nursery_renamed' | 'invite_cancelled' | 'join_rejected'
  name: string | null
  /** A room's new name. */
  to: string | null
}
/** POST /account { action: 'undo' }: what is left of it. */
export interface UndoneConnection {
  disconnected: boolean
  stillLinked: readonly LetIn[]
  nurseries: readonly LetInNursery[]
  roles: readonly RaisedRole[]
  /** The next phone approved on a nursery device becomes the owner. */
  noOwner: boolean
}
export interface LetIn {
  name: string
  devices: readonly string[]
  /** Undoing ends all their access, not only these devices'. */
  wholly: boolean
  /** By this device. */
  removable: boolean
}

/** POST /account-sign-in */
export type SignInStart =
  | { status: 'started'; url: string }
  /** If one of these people is the same person, their device has to be connected first. */
  | {
      status: 'start_elsewhere'
      people: {
        name: string
        accessRole: MemberRole
        /** Only for those who may see the family's devices. */
        deviceNames?: string[]
      }[]
    }

/** POST /account-sign-in/finish, on a device that is in no family. */
export type SignedIn =
  | { status: 'signed_in'; credential: DeviceCredential; memberName: string }
  | { status: 'choose_family'; families: { householdId: string; familyName: string; memberName: string; nurseryNames: string[] }[] }
  | { status: 'no_family' }

interface FamilyEntry { memberId: string; name: string; accessRole: MemberRole }
/** The same, on a linked device. */
export type AccountConnected =
  | { status: 'connected' }
  /** The account is another entry's: ask, naming both, and send `into` back to confirm. */
  | { status: 'confirm_merge'; from: FamilyEntry; into: FamilyEntry }
  /** This device is theirs now, with this role. */
  | ({ status: 'merged'; role: MonitorDeviceRole } & FamilyEntry)
/** With the 409 whose reason is 'connected_with_less'. */
export interface ConnectedWithLess extends FamilyEntry { canDisconnect: boolean }

/** GET /account */
export interface AccountState {
  /** What this person may connect. */
  providers: SignInProvider[]
  connected: { provider: SignInProvider; since: string } | null
  /** This person's own. */
  devices: { id: string; displayName: string; lastSeenAt: string | null; current: boolean; removableFrom?: string }[]
}

export interface MonitorBootstrapResponse {
  credential: DeviceCredential
  monitor: { id: string; displayName: string }
}

/**
 * The API's message to a device that has to wait, with reason 'too_new' and the
 * time in `until`. Older clients print it; newer ones say the time (utils/newDevice.ts).
 */
export const TOO_NEW = 'This device is new in your family, so it can’t do this during its first 7 days. Use a phone or iPad that has been in your family longer. If you no longer have one: on your phone, tap •••, Leave this family (or Sign out this phone), then start a new family with an iPad that isn’t linked to yours.'

/** The API's 404 message for a nursery that is gone, or that this device may not watch. */
export const NURSERY_NOT_FOUND = 'That nursery is not available to this device'
/** How the API's 410 for a nursery that was removed begins; its `reason` is 'nursery_removed'. */
export const NURSERY_REMOVED = 'This nursery was removed'
export const LAST_NURSERY = 'This is your family’s only nursery, so it can’t be removed. Replace its device instead.'

/** DELETE /nurseries/:id */
export interface RemovedNursery {
  removed: Pick<Nursery, 'id' | 'displayName'>
  /** False: its room could not be closed yet, so a phone may still be showing it. */
  disconnected: boolean
}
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

/** The nursery device is asking for approval now. */
export interface NurseryClaimAsked {
  requestId: string
  fingerprint: string
  status: 'pending'
  /** Only when this phone had asked with the same code before: what for, then. */
  nurseryName?: string
  replaces?: boolean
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
  | {
      status: 'approved'
      nursery: Pick<Nursery, 'id' | 'displayName'>
      /** False: an old room could not be closed, so a phone may still be showing the device from before. */
      disconnected: boolean
    }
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
/** The same, for removing a person. */
export const MEMBER_NOT_FOUND = 'Family member not found'

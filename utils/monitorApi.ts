import { directIsOff } from './direct/grant'
import { createPatience, inLimit, TOKEN_LIMIT_MS } from './inLimit'
import type { ChoicesAnswer } from './roomNotice/askChoices'
import type { SentNotice } from './roomNotice/sendNotice'
import type { NoticeChoice } from './roomNotice/noticeSign'
import type { PushAddress } from './pushAddress'
import type {
  AccountConnected,
  AccountState,
  ConnectedWithLess,
  CreatedFamilyInvite,
  CreateFamilyInvite,
  DeviceCredential,
  FamilyDevice,
  FamilyInvitesResponse,
  IdentifiedNursery,
  InviteProblem,
  MediaAnswer,
  UndoneConnection,
  MediaTokenResponse,
  MonitorBootstrapResponse,
  Nursery,
  NurseryClaimDecision,
  NurseryClaimInvite,
  NurseryClaimAsked, NurseryClaimResume,
  NurseryClaimState,
  NurseryClaimStatus,
  NurseryList,
  PairingInvite,
  PairingRequest,
  PresenceUpdate,
  RemovedNursery,
  SignedIn,
  SignInProvider,
  SignInStart
} from '../types/monitor'
import { Capacitor } from '@capacitor/core'
import { waitText } from './newDevice'

export class MonitorApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public reason?: InviteProblem | 'use_link' | 'nursery_removed' | 'connected_with_less' | 'another_account' | 'not_connected' | 'came_in_with_it' | 'some_told' | 'too_new',
    /** With 'nursery_removed': the name it had. */
    public nurseryName?: string,
    /** With 'connected_with_less': who has the account. */
    public entry?: ConnectedWithLess,
    /** With 'too_new': from when it can. */
    public until?: string
  ) {
    super(message)
  }
}

// Empty on the web, where the API is same-origin. The native apps load from
// capacitor://localhost, so their build must point at the deployed site
// (NUXT_PUBLIC_MONITOR_API_BASE, wired in plugins/monitorApi.ts).
let apiBase = ''

export const configureMonitorApi = (base: string | undefined): void => {
  apiBase = (base ?? '').trim().replace(/\/+$/, '')
}

/** The deployed API origin, for native code that calls the API itself. */
export const monitorApiBase = (): string => apiBase

const resolve = (path: string): string => {
  if (!apiBase && Capacitor.isNativePlatform()) {
    throw new MonitorApiError(0, 'This build is missing the monitor service address')
  }
  return `${apiBase}${path}`
}

// Tells the server this client understands the family-access API, so it can
// tell when builds that predate it are gone. Bump with breaking API changes.
// 2: remote invites (requests carry a purpose and role).
// 3: an answer to /media-token without a token (`homeOnly`).
export const CLIENT_API_LEVEL = 3
export const clientHeader = (): string => `riselight-${Capacitor.getPlatform()}; api=${CLIENT_API_LEVEL}`

const request = async <T>(
  path: string,
  options: RequestInit = {},
  credential?: DeviceCredential | null
): Promise<T> => {
  const headers = new Headers(options.headers)
  if (options.body) headers.set('content-type', 'application/json')
  headers.set('x-riselight-client', clientHeader())
  if (credential) headers.set('authorization', `Device ${credential.deviceId}.${credential.secret}`)
  const response = await fetch(resolve(path), { ...options, headers, cache: 'no-store' })
  const payload = await response.json().catch(() => ({})) as { error?: string; reason?: MonitorApiError['reason']; nurseryName?: string; entry?: ConnectedWithLess; until?: string }
  const message = payload.reason === 'too_new' && payload.until ? waitText(payload.until) : payload.error
  if (!response.ok) throw new MonitorApiError(response.status, message || 'Monitor service unavailable', payload.reason, payload.nurseryName, payload.entry, payload.until)
  return payload as T
}

// One for each thing asked, as a room is opened anew for every try.
const patience = new Map<string, ReturnType<typeof createPatience>>()
export const forgetPatienceForTests = (): void => patience.clear()

/** For what a device needs before it can connect: without an answer in time it is ended, and fails. A nursery always gives it the same time. */
const requestInTime = <T>(path: string, options: RequestInit, credential: DeviceCredential, nurseryId = ''): Promise<T> => {
  const ask = (signal: AbortSignal): Promise<T> => request<T>(path, { ...options, signal }, credential)
  if (credential.role === 'monitor') {
    const asking = new AbortController()
    return inLimit(ask(asking.signal), TOKEN_LIMIT_MS, () => asking.abort())
  }
  const key = `${path} ${credential.deviceId} ${nurseryId}`
  const inTime = patience.get(key) ?? createPatience()
  patience.set(key, inTime)
  return inTime(ask)
}

export const bootstrapMonitor = (displayName: string): Promise<MonitorBootstrapResponse> => request('/monitor-bootstrap', {
  method: 'POST', body: JSON.stringify({ displayName })
})

export const createPairingInvite = (credential: DeviceCredential): Promise<PairingInvite> => request('/pairing-invites', {
  method: 'POST', body: '{}'
}, credential)

export const redeemPairingInvite = (
  invite: string,
  deviceName: string,
  deviceSecret: string
): Promise<{ requestId: string; fingerprint: string; status: 'pending' }> => request('/pairing-invites/redeem', {
  method: 'POST', body: JSON.stringify({ invite, deviceName, deviceSecret })
})

export const getPairingStatus = async (
  requestId: string,
  deviceSecret: string
): Promise<{
  status: 'pending' | 'approved' | 'rejected'
  credential?: DeviceCredential
  /** With 'pending': nobody approved it in time, and nobody can now. */
  expired?: boolean
  /** With 'rejected': the invitation itself was cancelled. */
  cancelled?: boolean
}> => request(
  `/pairing-requests/${encodeURIComponent(requestId)}`,
  { headers: { 'x-pairing-device-secret': deviceSecret } }
)

export interface JoinRequestAccepted {
  requestId: string
  fingerprint: string
  status: 'pending'
  // Absent when the invitation was the nursery's in-person code.
  kind?: 'member' | 'device'
  inviterName?: string | null
  expiresAt?: string
}

/** Spends an invitation sent from a parent's phone on a request to join. */
export const askToJoin = (
  invite: { token?: string; code?: string },
  deviceName: string,
  deviceSecret: string
): Promise<JoinRequestAccepted> => request('/pairing-invites/redeem', {
  method: 'POST',
  body: JSON.stringify({ ...(invite.token ? { invite: invite.token } : { code: invite.code }), deviceName, deviceSecret })
})

export const getFamilyInvites = (credential: DeviceCredential): Promise<FamilyInvitesResponse> =>
  request('/family-invites', {}, credential)

export const createFamilyInvite = (invite: CreateFamilyInvite, credential: DeviceCredential): Promise<CreatedFamilyInvite> =>
  request('/family-invites', { method: 'POST', body: JSON.stringify(invite) }, credential)

export const cancelFamilyInvite = (id: string, credential: DeviceCredential): Promise<{ cancelled: true }> =>
  request(`/family-invites/${encodeURIComponent(id)}`, { method: 'DELETE' }, credential)

export const decidePairing = (
  requestId: string,
  action: 'approve' | 'reject',
  credential: DeviceCredential,
  /** The six digits on the new phone; needed to approve a remote request. */
  code?: string
): Promise<{ status: string; deviceId?: string; role?: string }> => request(
  `/pairing-requests/${encodeURIComponent(requestId)}`,
  { method: 'POST', body: JSON.stringify({ action, code }) },
  credential
)

export const getFamilyDevices = (
  credential: DeviceCredential
): Promise<{ devices: FamilyDevice[]; pending: PairingRequest[] }> => request('/family-devices', {}, credential)

export interface Revoked {
  revoked: true
  /** False when a live view may still be open. Absent from older servers. */
  disconnected?: boolean
}

export const removeFamilyMember = (memberId: string, credential: DeviceCredential): Promise<Revoked> => request(
  `/family-devices?member=${encodeURIComponent(memberId)}`,
  { method: 'DELETE' },
  credential
)

export const revokeFamilyDevice = (id: string, credential: DeviceCredential): Promise<Revoked> => request(
  `/family-devices/${encodeURIComponent(id)}`,
  { method: 'DELETE' },
  credential
)

/** The ways to sign in that are set up. */
export const getSignInProviders = async (): Promise<SignInProvider[]> =>
  (await request<{ providers: SignInProvider[] }>('/account-sign-in')).providers

/** With a credential: to connect an account to this device's person. */
export const startSignIn = (
  provider: SignInProvider, deviceSecret: string, credential: DeviceCredential | null, notListed = false
): Promise<SignInStart> =>
  request('/account-sign-in', { method: 'POST', body: JSON.stringify({ provider, deviceSecret, notListed }) }, credential)

export interface ProvenSignIn { deviceSecret: string; completion: string }
export const finishSignIn = ({ deviceSecret, completion }: ProvenSignIn, deviceName: string, householdId?: string): Promise<SignedIn> =>
  request('/account-sign-in/finish', { method: 'POST', body: JSON.stringify({ deviceSecret, completion, deviceName, householdId }) })
export const connectAccount = ({ deviceSecret, completion }: ProvenSignIn, credential: DeviceCredential, confirmMemberId?: string): Promise<AccountConnected> =>
  request('/account-sign-in/finish', { method: 'POST', body: JSON.stringify({ deviceSecret, completion, confirmMemberId }) }, credential)

export const getAccount = (credential: DeviceCredential): Promise<AccountState> => request('/account', {}, credential)
const accountAction = <T>(body: Record<string, unknown>, credential: DeviceCredential, signal?: AbortSignal): Promise<T> =>
  request('/account', { method: 'POST', body: JSON.stringify(body), signal }, credential)
/** One's own, or that of somebody one manages. `accountDeleted`: false if another family still uses it; null about somebody else's. */
export const disconnectAccount = (credential: DeviceCredential, memberId?: string): Promise<{ accountDeleted: boolean | null }> =>
  accountAction({ action: 'disconnect', memberId }, credential)
/** `nurseryIds`: nursery devices that came in that way and go too. No others are touched. */
export const undoConnection = (connectionId: number, nurseryIds: string[], credential: DeviceCredential): Promise<UndoneConnection> =>
  accountAction({ action: 'undo', connectionId, nurseryIds }, credential)
/** "That was me", for this person on all their devices. */
export const confirmConnection = (connectionId: number, credential: DeviceCredential): Promise<unknown> =>
  accountAction({ action: 'confirm', connectionId }, credential)
export const noteAddition = (additionId: number, credential: DeviceCredential): Promise<unknown> =>
  accountAction({ action: 'noted', additionId }, credential)
/** This device only. */
export const signOutDevice = (credential: DeviceCredential, signal?: AbortSignal): Promise<unknown> =>
  accountAction({ action: 'sign_out' }, credential, signal)

/** From a nursery: phones that chose it are told of sound or movement in its room. Only the word is sent, never what was heard or seen. Answers what phones want now. */
export const sendRoomNotice = async (credential: DeviceCredential, notice: SentNotice, signal: AbortSignal): Promise<ChoicesAnswer & { taken: boolean }> => {
  const body = JSON.stringify({ nurseryId: credential.monitorId, ...notice })
  const answer = await request<ChoicesAnswer & { taken: boolean }>('/room-notice', { method: 'POST', body, signal }, credential)
  // A site without this answers every address with its page.
  if (typeof answer.taken !== 'boolean') throw new Error('The notice was not taken')
  return answer
}
/** From a nursery: what its phones want to be told of now. */
export const getNoticeChoice = (credential: DeviceCredential, signal: AbortSignal): Promise<ChoicesAnswer> =>
  request('/room-notice', { signal }, credential)

/** GET /notice-settings: what this phone chose for each room it may watch. */
export type NoticeSettings = { offered: false } | { offered: true; reachable: boolean; rooms: { id: string; choice: NoticeChoice }[] }
export const getNoticeSettings = (credential: DeviceCredential, signal: AbortSignal): Promise<NoticeSettings> =>
  request('/notice-settings', { signal }, credential)
/** One choice for one room, or where this phone is reached. False where alerts are off by now. */
export const saveNoticeSetting = async (
  credential: DeviceCredential, setting: { nurseryId: string; choice: NoticeChoice } | PushAddress, signal: AbortSignal
): Promise<boolean> => (await request<{ offered?: boolean }>('/notice-settings', { method: 'POST', body: JSON.stringify(setting), signal }, credential)).offered === true
/** For a phone that leaves its family: no alerts any more, and no address kept. */
export const forgetNoticeSettings = async (credential: DeviceCredential, signal: AbortSignal): Promise<void> => {
  const { forgotten } = await request<{ forgotten?: boolean }>('/notice-settings', { method: 'DELETE', signal }, credential)
  if (forgotten !== true) throw new Error('Nothing was forgotten')
}

export const getMediaToken = (
  credential: DeviceCredential,
  purpose: MediaTokenResponse['purpose'] = 'video',
  /** Which room to open; omitted means the device's home nursery. */
  nurseryId?: string,
  /** For whoever gives up by itself; otherwise it fails without an answer in time. */
  signal?: AbortSignal,
  /** A phone whose family had no LiveKit, as far as it knows: if it has now, its iPad has to hear of it too. */
  wasHomeOnly = false
): Promise<MediaAnswer> => {
  // An iPad's page from before it heard of a later Off, or told phones how it goes, is never asked to listen for them.
  const body = JSON.stringify({ purpose, nurseryId, ...(credential.role === 'monitor' && { followsChoices: true }), ...(wasHomeOnly && { wasHomeOnly }) })
  const options = { method: 'POST', body }
  return signal ? request('/media-token', { ...options, signal }, credential) : requestInTime('/media-token', options, credential, nurseryId)
}

/**
 * `grant` and `publicKey` as from getDirectGrant, if a fingerprint was sent.
 * `devices` as from getDirectAccess, for an iPad. Neither where direct is off.
 */
export type ConnectionTicket = { enabled: false } | {
  enabled: true; url: string; ticket: string; grant?: string; publicKey?: string; devices?: string[]
  /** As from getDirectAccess, beside `devices`. */
  talk?: true
  /** For an iPad: what it asks checkConnection() with. */
  pass?: string
  /** For the iPhone app: as in the media token. */
  alerts?: true
}
export type OpenTicket = Extract<ConnectionTicket, { enabled: true }>

/** How this device connects to the connection service, if its family has it. A phone says for which nursery. */
export const getConnectionTicket = (
  credential: DeviceCredential, nurseryId?: string, fingerprint?: string
): Promise<ConnectionTicket> => requestInTime('/connection-ticket', {
  method: 'POST', body: JSON.stringify({ ...(nurseryId && { nurseryId, purpose: 'video' }), fingerprint })
}, credential, nurseryId)

/** Has our server send this iPad word through the connection service, as it would to call it back. */
export const checkConnection = (pass: string): Promise<{ reached: boolean }> =>
  request('/connection-check', { method: 'POST', body: JSON.stringify({ pass }) })

/** Our server's word about this device's certificate, for a direct connection. */
export const getDirectGrant = async (
  credential: DeviceCredential, fingerprint: string, nurseryId?: string
): Promise<{ grant: string; publicKey: string }> => {
  const answer = await requestInTime<{ enabled: false } | { enabled: true; grant: string; publicKey: string }>('/direct-grant', {
    method: 'POST', body: JSON.stringify({ fingerprint, nurseryId })
  }, credential, nurseryId)
  if (!answer.enabled) throw directIsOff()
  return answer
}

/** The phones that may watch this nursery now, and whether parents may talk to it, absent when that is off. */
export const getDirectAccess = (credential: DeviceCredential): Promise<{ devices: string[]; talk?: true }> => request('/direct-access', {}, credential)

/** For a nursery iPad: the phones that may change this room's light now. */
export const getRoomControl = (credential: DeviceCredential): Promise<{ devices: string[] }> => request('/room-control', {}, credential)

export const getNurseries = (credential: DeviceCredential): Promise<NurseryList> => request('/nurseries', {}, credential)
/** With the pass of the last answer: only how the iPads are, or the whole list if more may have changed. */
export const getNurseryPresence = (credential: DeviceCredential, pass: string): Promise<NurseryList | PresenceUpdate> =>
  request('/nurseries', { headers: { 'x-riselight-pass': pass } }, credential)

export const renameNursery = (
  id: string,
  displayName: string,
  credential: DeviceCredential
): Promise<{ nursery: Pick<Nursery, 'id' | 'displayName'> }> => request(
  `/nurseries/${encodeURIComponent(id)}`,
  { method: 'POST', body: JSON.stringify({ displayName }) },
  credential
)

/** "Which iPad is this?": its device shows its name large for a moment. */
/** A nursery device naming itself. Answers with the name it has: somebody may have chosen one. */
export const nameNursery = (id: string, displayName: string, credential: DeviceCredential): Promise<{ nursery: { id: string; displayName: string } }> =>
  request(`/nurseries/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ displayName, ifUnnamed: true }) }, credential)

export const identifyNursery = (id: string, credential: DeviceCredential): Promise<IdentifiedNursery> =>
  request(`/nurseries/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ identify: true }) }, credential)

/** Its device loses access, and the room disappears for the whole family. */
export const removeNursery = (id: string, credential: DeviceCredential): Promise<RemovedNursery> =>
  request(`/nurseries/${encodeURIComponent(id)}`, { method: 'DELETE' }, credential)

export const createNurseryClaim = (credential: DeviceCredential): Promise<NurseryClaimInvite> =>
  request('/nursery-claims', { method: 'POST', body: '{}' }, credential)

export const getNurseryClaimState = (credential: DeviceCredential): Promise<NurseryClaimState> =>
  request('/nursery-claims', {}, credential)

/** This phone's own unfinished request to add a nursery, if it has one. */
export const getUnfinishedNurseryClaim = (credential: DeviceCredential): Promise<NurseryClaimResume> =>
  request('/nursery-claims', {}, credential)

export const decideNurseryClaim = (
  id: string,
  action: 'approve' | 'reject',
  credential: DeviceCredential
): Promise<NurseryClaimDecision> => request(
  `/nursery-claims/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ action }) }, credential)

/** Asks to add the nursery showing this code, under a new name or in place of an existing nursery. */
export const redeemNurseryClaim = (
  claim: string,
  as: { displayName: string } | { replaceNurseryId: string },
  credential: DeviceCredential
): Promise<NurseryClaimAsked> => request(
  '/nursery-claims/redeem', { method: 'POST', body: JSON.stringify({ claim, ...as }) }, credential)

export const getNurseryClaimStatus = (id: string, credential: DeviceCredential): Promise<NurseryClaimStatus> =>
  request(`/nursery-claims/${encodeURIComponent(id)}`, {}, credential)

import { computed, getCurrentInstance, onBeforeUnmount, reactive, readonly, ref } from 'vue'
import type { DeviceCredential, FamilyDevice, PairingInvite, PairingRequest } from '../types/monitor'
import { DEVICE_NOT_FOUND, MEMBER_NOT_FOUND } from '../types/monitor'
import { bootstrapMonitor, createPairingInvite, decidePairing, getFamilyDevices, MonitorApiError, removeFamilyMember, revokeFamilyDevice, type Revoked } from '../utils/monitorApi'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
import { suggestNurseryName, withNurseryName } from '../utils/nurseryNames'
import { isInPersonRequest } from '../utils/pairingSlot'
import { useCodeEntry } from './useCodeEntry'
import { useMonitorCredential } from './useMonitorCredential'
import { useNurseryIdentity } from './useNurseryIdentity'

const devices = ref<FamilyDevice[]>([])
/** Whether the family has a phone, as far as this device has heard. */
export const hasPhone = computed(() => devices.value.some(device => device.role !== 'monitor' && !device.revokedAt))
/** The list above is the server's, not just empty. */
const loaded = ref(false)
/** The family it is certain for. Null from the moment a phone is let in until the list is there again. */
const certainFor = ref<string | null>(null)
const pending = ref<PairingRequest[]>([])
const invite = ref<PairingInvite | null>(null)
const inviteQr = ref<string | null>(null)
const busy = ref(false)
let latestInviteRequest = 0
// Bumped by forget(): a family list request still in flight when this device
// leaves must not write the old family back into memory.
let familyGeneration = 0
// Pairing requests with an approve/reject call in flight. Kept apart from
// `busy`, which the other family actions share: deciding runs alongside them.
const deciding = reactive(new Set<string>())
// The error each request's decide() showed, so that request's own success can
// clear it without wiping another request's or action's error.
const decideErrors = new Map<string, string>()
const error = ref<string | null>(null)

// Invitations are single-use and live for five minutes (pairing-invites.ts).
const INVITE_TTL_MS = 5 * 60_000
// The countdown ends this much before the server's deadline (network latency
// and the gap between the server stamping it and this device receiving it), so
// a code is never shown alive after it has died.
const INVITE_MARGIN_MS = 5_000

// The access is gone, but the server could not close the live room.
export const STILL_OPEN = 'Access ended, but an open view may last 15 minutes. Turn the nursery’s monitor off and on to end it now.'

// Two clocks, kept apart. The countdown runs on THIS device's clock from the
// moment the invite arrived plus the server's duration, so a device clock that
// is minutes fast or slow can neither hide a live code nor keep a dead one.
// Whether a request used the code is judged on the SERVER's clock only
// (request createdAt vs the invite's server-side creation time).
const deadline = ref<number | null>(null)
let createdOnServerAt: number | null = null

const startInvite = (created: PairingInvite, receivedAt: number): void => {
  const ttlMs = typeof created.expiresInSeconds === 'number' ? created.expiresInSeconds * 1000 : null
  deadline.value = ttlMs === null ? Date.parse(created.expiresAt) : receivedAt + ttlMs - INVITE_MARGIN_MS
  createdOnServerAt = Date.parse(created.expiresAt) - (ttlMs ?? INVITE_TTL_MS)
}

// Ticks once a second, but only while an unexpired invite is on screen.
const now = ref(Date.now())
let ticker: ReturnType<typeof setInterval> | null = null
let consumers = 0

const stopTicker = (): void => {
  if (ticker) {
    clearInterval(ticker)
    ticker = null
  }
}

const syncTicker = (): void => {
  const expiry = deadline.value
  now.value = Date.now()
  if (expiry === null || now.value >= expiry || consumers === 0) {
    stopTicker()
    return
  }
  if (!ticker) {
    ticker = setInterval(syncTicker, 1000)
  }
}

const clearInvite = (): void => {
  invite.value = null
  inviteQr.value = null
  deadline.value = null
  createdOnServerAt = null
  stopTicker()
}

// Drops the family list, pending requests and any invite held in memory, for
// when this device leaves the family.
const forget = (): void => {
  latestInviteRequest++
  familyGeneration++
  decideErrors.clear()
  clearInvite()
  devices.value = []
  loaded.value = false
  certainFor.value = null
  pending.value = []
  error.value = null
  busy.value = false
}

const inviteSecondsLeft = computed(() => {
  const expiry = deadline.value
  return expiry === null ? 0 : Math.max(0, Math.ceil((expiry - now.value) / 1000))
})
// True only for an invite that existed and ran out; there is no "expired" with no invite.
const inviteExpired = computed(() => invite.value !== null && inviteSecondsLeft.value === 0)
const inviteCountdown = computed(() => {
  const seconds = inviteSecondsLeft.value
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
})

export const useMonitorFamily = () => {
  const credentials = useMonitorCredential()
  if (getCurrentInstance()) {
    consumers += 1
    syncTicker()
    onBeforeUnmount(() => {
      consumers -= 1
      if (consumers <= 0) {
        consumers = 0
        stopTicker()
      }
    })
  }
  const canManage = computed(() => ['monitor', 'owner'].includes(credentials.credential.value?.role ?? ''))

  /** Gives this device an identity, as a nursery in a family of its own that isn't set up yet. It names itself. False if it had one already. */
  const initialize = async (displayName = suggestNurseryName()): Promise<boolean> => {
    if (credentials.credential.value) return false
    busy.value = true
    error.value = null
    try {
      if (await credentials.recheck()) {
        // Set up as this nursery in another tab: nothing left to do.
        if ((credentials.credential.value as DeviceCredential | null)?.role === 'monitor') return false
        throw new AlreadyInFamilyError()
      }
      const response = await bootstrapMonitor(displayName)
      const undo = useNurseryIdentity().beginUnfinished(response.credential.deviceId)
      try {
        await credentials.save(response.credential)
      } catch (cause) {
        undo()
        throw cause
      }
      if (response.monitor) useNurseryIdentity().heard(response.monitor)
      return true
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : 'Could not set up the monitor'
      throw cause
    } finally {
      busy.value = false
    }
  }

  /** True if the list is the server's from just now. */
  const refresh = async (): Promise<boolean> => {
    const credential = credentials.credential.value
    if (!credential || !canManage.value) return false
    const generation = familyGeneration
    try {
      const response = await getFamilyDevices(credential)
      if (generation !== familyGeneration) return false
      devices.value = response.devices
      loaded.value = true
      certainFor.value = credential.householdId
      pending.value = response.pending
      // An in-person request newer than the invitation means someone used it: the code is
      // spent, so take it down and let the approve/reject card take its place.
      const createdAt = createdOnServerAt
      if (createdAt !== null && response.pending.some(request => isInPersonRequest(request) && Date.parse(request.createdAt) >= createdAt)) {
        clearInvite()
      }
      return true
    } catch (cause) {
      if (generation !== familyGeneration) return false
      error.value = cause instanceof Error ? cause.message : 'Could not load family access'
      return false
    }
  }

  const makeInvite = async (): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential || busy.value) return
    // Only the newest call may touch the invite or QR: busy is shared with the
    // other family actions, so an older call can still be in flight when a
    // newer one starts, and its late result or failure must not clobber it.
    const requestId = ++latestInviteRequest
    const isLatest = (): boolean => requestId === latestInviteRequest
    busy.value = true
    error.value = null
    // Never leave an old code up: a failure below must show an error, not a
    // QR that may already be used or expired.
    clearInvite()
    try {
      const answer = await createPairingInvite(credential)
      const receivedAt = Date.now()
      // So the phone can say which nursery it is about to link.
      const created = { ...answer, qrPayload: withNurseryName(answer.qrPayload, useNurseryIdentity().name.value) }
      const { default: QRCode } = await import('qrcode')
      const qr = await QRCode.toDataURL(created.qrPayload, { width: 320, margin: 2 })
      if (!isLatest()) return
      inviteQr.value = qr
      invite.value = created
      startInvite(created, receivedAt)
      syncTicker()
    } catch (cause) {
      if (!isLatest()) return
      clearInvite()
      error.value = cause instanceof Error ? cause.message : 'Could not create an invitation'
    } finally {
      if (isLatest()) busy.value = false
    }
  }

  /** True once the answer is in. With a code, a failure is shown on that request's card instead of in `error`. */
  const decide = async (requestId: string, action: 'approve' | 'reject', code?: string): Promise<boolean> => {
    const credential = credentials.credential.value
    // A double tap must not decide the same request twice. Other family
    // actions may still run meanwhile (approving while a code is being made).
    if (!credential || deciding.has(requestId)) return false
    deciding.add(requestId)
    if (action === 'approve') certainFor.value = null
    const generation = familyGeneration
    try {
      await decidePairing(requestId, action, credential, code)
    } catch (cause) {
      // Left the family meanwhile: the error is about a family it's not in.
      if (generation !== familyGeneration) {
        deciding.delete(requestId)
        return false
      }
      const message = cause instanceof Error
        ? cause.message
        : action === 'approve' ? 'Could not approve this device' : 'Could not reject this device'
      if (code !== undefined) {
        useCodeEntry().fail(requestId, message)
        // It may have been turned down, or answered by someone else.
        await refresh()
      } else {
        decideErrors.set(requestId, message)
        error.value = message
      }
      deciding.delete(requestId)
      return false
    }
    const earlier = decideErrors.get(requestId)
    decideErrors.delete(requestId)
    if (earlier !== undefined && error.value === earlier) error.value = null
    try {
      await refresh()
    } finally {
      deciding.delete(requestId)
    }
    return true
  }

  const endAccess = async (send: (credential: DeviceCredential) => Promise<Revoked>, alreadyGone: string, fallback: string): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential || busy.value) return
    busy.value = true
    error.value = null
    let stillOpen = false
    try {
      stillOpen = (await send(credential)).disconnected === false
    } catch (cause) {
      // The server's own 404 means the device is already revoked or gone, so
      // the refresh below drops it, which is what the nursery asked for. Any
      // other failure (including a generic 404 from a wrong host or route)
      // keeps its error and skips the refresh so the message is not replaced.
      if (!(cause instanceof MonitorApiError && cause.status === 404 && cause.message === alreadyGone)) {
        error.value = cause instanceof Error ? cause.message : fallback
        busy.value = false
        return
      }
    }
    try {
      await refresh()
    } finally {
      busy.value = false
    }
    if (stillOpen) error.value = STILL_OPEN
  }

  const revoke = (deviceId: string): Promise<void> =>
    endAccess(credential => revokeFamilyDevice(deviceId, credential), DEVICE_NOT_FOUND, 'Could not remove this device')

  /** Removes a person, with every phone they have. */
  const removePerson = (memberId: string): Promise<void> =>
    endAccess(credential => removeFamilyMember(memberId, credential), MEMBER_NOT_FOUND, 'Could not remove this person')

  return {
    credential: credentials.credential,
    credentialReady: credentials.ready,
    canManage,
    devices: readonly(devices),
    loaded: readonly(loaded),
    certainFor: readonly(certainFor),
    pending: readonly(pending),
    invite: readonly(invite),
    inviteQr: readonly(inviteQr),
    inviteSecondsLeft,
    inviteExpired,
    inviteCountdown,
    busy: readonly(busy),
    error: readonly(error),
    loadCredential: credentials.load,
    initialize,
    refresh,
    makeInvite,
    decide,
    isDeciding: (requestId: string): boolean => deciding.has(requestId),
    revoke,
    removePerson,
    forget
  }
}

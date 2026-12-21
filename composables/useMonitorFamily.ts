import { computed, getCurrentInstance, onBeforeUnmount, readonly, ref } from 'vue'
import type { FamilyDevice, PairingInvite, PairingRequest } from '../types/monitor'
import { DEVICE_NOT_FOUND } from '../types/monitor'
import { bootstrapMonitor, createPairingInvite, decidePairing, getFamilyDevices, MonitorApiError, revokeFamilyDevice } from '../utils/monitorApi'
import { useMonitorCredential } from './useMonitorCredential'

const devices = ref<FamilyDevice[]>([])
const pending = ref<PairingRequest[]>([])
const invite = ref<PairingInvite | null>(null)
const inviteQr = ref<string | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)

// Invitations are single-use and live for five minutes (pairing-invites.ts).
// The server's createdAt for the invite is therefore expiresAt minus this, which
// keeps the "was it used?" check on the server's clock, not this device's.
const INVITE_TTL_MS = 5 * 60_000

// Ticks once a second, but only while an unexpired invite is on screen.
const now = ref(Date.now())
let ticker: ReturnType<typeof setInterval> | null = null
let consumers = 0

const expiresAtMs = (): number | null => (invite.value ? Date.parse(invite.value.expiresAt) : null)

const stopTicker = (): void => {
  if (ticker) {
    clearInterval(ticker)
    ticker = null
  }
}

const syncTicker = (): void => {
  const expiry = expiresAtMs()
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
  stopTicker()
}

const inviteSecondsLeft = computed(() => {
  const expiry = expiresAtMs()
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

  const initialize = async (displayName = 'Nursery'): Promise<void> => {
    if (credentials.credential.value) return
    busy.value = true
    error.value = null
    try {
      const response = await bootstrapMonitor(displayName)
      await credentials.save(response.credential)
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : 'Could not set up the monitor'
      throw cause
    } finally {
      busy.value = false
    }
  }

  const refresh = async (): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential || !canManage.value) return
    try {
      const response = await getFamilyDevices(credential)
      devices.value = response.devices
      pending.value = response.pending
      // A request newer than the invitation means someone used it: the code is
      // spent, so take it down and let the approve/reject card take its place.
      const expiry = expiresAtMs()
      if (expiry !== null && response.pending.some(request => Date.parse(request.createdAt) >= expiry - INVITE_TTL_MS)) {
        clearInvite()
      }
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : 'Could not load family access'
    }
  }

  const makeInvite = async (): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential) return
    busy.value = true
    error.value = null
    // Never leave an old code up: a failure below must show an error, not a
    // QR that may already be used or expired.
    clearInvite()
    try {
      const created = await createPairingInvite(credential)
      const { default: QRCode } = await import('qrcode')
      inviteQr.value = await QRCode.toDataURL(created.qrPayload, { width: 320, margin: 2 })
      invite.value = created
      syncTicker()
    } catch (cause) {
      clearInvite()
      error.value = cause instanceof Error ? cause.message : 'Could not create an invitation'
    } finally {
      busy.value = false
    }
  }

  const decide = async (requestId: string, action: 'approve' | 'reject'): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential) return
    busy.value = true
    try {
      await decidePairing(requestId, action, credential)
      await refresh()
    } finally {
      busy.value = false
    }
  }

  const revoke = async (deviceId: string): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential || busy.value) return
    busy.value = true
    error.value = null
    try {
      await revokeFamilyDevice(deviceId, credential)
    } catch (cause) {
      // The server's own 404 means the device is already revoked or gone, so
      // the refresh below drops it, which is what the nursery asked for. Any
      // other failure (including a generic 404 from a wrong host or route)
      // keeps its error and skips the refresh so the message is not replaced.
      if (!(cause instanceof MonitorApiError && cause.status === 404 && cause.message === DEVICE_NOT_FOUND)) {
        error.value = cause instanceof Error ? cause.message : 'Could not remove this device'
        busy.value = false
        return
      }
    }
    try {
      await refresh()
    } finally {
      busy.value = false
    }
  }

  return {
    credential: credentials.credential,
    credentialReady: credentials.ready,
    canManage,
    devices: readonly(devices),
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
    revoke
  }
}

import { computed, readonly, ref } from 'vue'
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

export const useMonitorFamily = () => {
  const credentials = useMonitorCredential()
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
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : 'Could not load family access'
    }
  }

  const makeInvite = async (): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential) return
    busy.value = true
    error.value = null
    try {
      invite.value = await createPairingInvite(credential)
      const { default: QRCode } = await import('qrcode')
      inviteQr.value = await QRCode.toDataURL(invite.value.qrPayload, { width: 320, margin: 2 })
    } catch (cause) {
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

import { readonly, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import { KeychainAccess, SecureStorage } from '@aparajita/capacitor-secure-storage'
import type { DeviceCredential } from '../types/monitor'
import { purgeCachedMonitorResponses } from '../utils/monitorCache'

const STORAGE_KEY = 'riselight-monitor-credential-v1'
const credential = ref<DeviceCredential | null>(null)
const ready = ref(false)
const error = ref<string | null>(null)
let loading: Promise<void> | null = null

const validCredential = (value: unknown): value is DeviceCredential => {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return typeof item.deviceId === 'string' && typeof item.secret === 'string' &&
    ['monitor', 'owner', 'viewer'].includes(String(item.role)) &&
    typeof item.monitorId === 'string' && typeof item.householdId === 'string' && typeof item.displayName === 'string'
}

const load = async (): Promise<void> => {
  if (loading) return loading
  loading = (async () => {
    try {
      await SecureStorage.setKeyPrefix('riselight_')
      if (Capacitor.getPlatform() === 'ios') {
        await SecureStorage.setDefaultKeychainAccess(KeychainAccess.afterFirstUnlockThisDeviceOnly)
      }
      const stored = await SecureStorage.get(STORAGE_KEY)
      credential.value = validCredential(stored) ? stored : null
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : 'Secure storage is unavailable'
    } finally {
      ready.value = true
    }
  })()
  return loading
}

const save = async (value: DeviceCredential): Promise<void> => {
  await load()
  await SecureStorage.set(STORAGE_KEY, value as unknown as Record<string, unknown>)
  credential.value = value
  error.value = null
}

// Forgets this device's access: the stored secret, and any API response an
// older service worker cached (one of them, an approved pairing request, holds
// the same secret). The purge runs even if removing the secret fails, and that
// failure still reaches the caller. The credential in memory is only dropped
// once the stored secret is gone: otherwise the page would look like it had
// left while the next launch quietly rejoins the family.
const clear = async (): Promise<void> => {
  try {
    await load()
    await SecureStorage.remove(STORAGE_KEY)
    credential.value = null
  } finally {
    await purgeCachedMonitorResponses()
  }
}

export const useMonitorCredential = () => ({
  credential: readonly(credential),
  ready: readonly(ready),
  error: readonly(error),
  load,
  save,
  clear
})

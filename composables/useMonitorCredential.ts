import { readonly, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import { KeychainAccess, SecureStorage } from '@aparajita/capacitor-secure-storage'
import type { DeviceCredential } from '../types/monitor'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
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

const readStored = async (): Promise<DeviceCredential | null> => {
  const stored = await SecureStorage.get(STORAGE_KEY).catch(() => null)
  return validCredential(stored) ? stored : null
}

/** Whether this device is in a family by now. Another tab may have joined one since this page opened. */
const recheck = async (): Promise<boolean> => {
  await load()
  if (!credential.value) credential.value = await readStored()
  return credential.value !== null
}

// Never over another family's: leaving one is always its own, asked-for step.
const save = async (value: DeviceCredential): Promise<void> => {
  await load()
  const stored = await readStored()
  if (stored && stored.deviceId !== value.deviceId) {
    credential.value = stored
    throw new AlreadyInFamilyError()
  }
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
  recheck,
  save,
  clear
})

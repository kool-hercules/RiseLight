import { readonly, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import { KeychainAccess, SecureStorage } from '@aparajita/capacitor-secure-storage'
import type { DeviceCredential } from '../types/monitor'
import { AlreadyInFamilyError, UnreadableSetupError } from '../utils/alreadyInFamily'
import { noteRingNewsTold } from '../utils/lostSoundRing'
import { purgeCachedMonitorResponses } from '../utils/monitorCache'
import { getBrowserStorage } from '../utils/safeStorage'
import { writeOpensOn } from '../utils/startPage'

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

const READ_TRIES = 3
const READ_RETRY_MS = 200
const LOOK_AGAIN_MS = 5_000

const readStored = async (): Promise<DeviceCredential | null> => {
  for (let attempt = 1; ; attempt++) {
    try {
      const stored = await SecureStorage.get(STORAGE_KEY)
      return validCredential(stored) ? stored : null
    } catch (cause) {
      // Damaged for good: nothing there that could still be used.
      if ((cause as { code?: string } | null)?.code === 'invalidData') return null
      if (attempt < READ_TRIES) {
        await new Promise(resolve => setTimeout(resolve, READ_RETRY_MS))
        continue
      }
      // Android can lose the key to what it stored, for good, and still store
      // something new. Refusing there would shut this device out forever. In a
      // browser, storage that can't be read can't be written either.
      if (Capacitor.getPlatform() === 'android') return null
      throw new UnreadableSetupError()
    }
  }
}

// A nursery that couldn't read its setup as it started has nobody there to
// open it again, so it keeps looking until there is an answer.
const lookAgain = (): void => {
  setTimeout(async () => {
    if (credential.value) return
    try {
      credential.value = await readStored()
      error.value = null
    } catch {
      lookAgain()
    }
  }, LOOK_AGAIN_MS)
}

const load = async (): Promise<void> => {
  if (loading) return loading
  loading = (async () => {
    try {
      await SecureStorage.setKeyPrefix('riselight_')
      if (Capacitor.getPlatform() === 'ios') {
        await SecureStorage.setDefaultKeychainAccess(KeychainAccess.afterFirstUnlockThisDeviceOnly)
      }
      credential.value = await readStored()
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : 'Secure storage is unavailable'
      lookAgain()
    } finally {
      ready.value = true
    }
  })()
  return loading
}

/** Whether this device is set up as a nursery now, also if another tab did that since this page opened. */
export const isStoredAsNursery = async (): Promise<boolean> => {
  await load()
  return (await readStored())?.role === 'monitor'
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
  // New here: it never rang by itself for them.
  if (!stored) {
    noteRingNewsTold()
    writeOpensOn(getBrowserStorage(), value.role === 'monitor' ? 'light' : 'rooms')
  }
}

// Forgets this device's access: the stored secret, and any API response an
// older service worker cached (one of them, an approved pairing request, holds
// the same secret). The purge runs even if removing the secret fails, and that
// failure still reaches the caller. The credential in memory is only dropped
// once the stored secret is gone: otherwise the page would look like it had
// left while the next launch quietly rejoins the family.
//
// Only what this page knows is forgotten. If another tab has put this device in
// a different family since, that one stays, and is the one in memory now.
const clear = async (): Promise<void> => {
  let other: DeviceCredential | null = null
  try {
    await load()
    const stored = await readStored()
    if (stored && stored.deviceId !== credential.value?.deviceId) {
      other = stored
    } else {
      await SecureStorage.remove(STORAGE_KEY)
      credential.value = null
    }
  } finally {
    await purgeCachedMonitorResponses()
  }
  if (!other) return
  credential.value = other
  throw new AlreadyInFamilyError()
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

import { readonly, ref } from 'vue'
import { SecureStorage } from '@aparajita/capacitor-secure-storage'
import { useMonitorCredential } from './useMonitorCredential'

// A request to join a family that is waiting for someone to approve it. Kept
// in secure storage beside the credential it will turn into, so closing the
// app doesn't lose a request whose invitation is already spent.

const STORAGE_KEY = 'riselight-pending-join-v1'

export interface PendingJoin {
  requestId: string
  /** Becomes this device's credential once approved. */
  secret: string
  fingerprint: string
  inviterName: string | null
  forOwnPhone: boolean
  expiresAt: string
}

const pendingJoin = ref<PendingJoin | null>(null)

const isPendingJoin = (value: unknown): value is PendingJoin => {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return ['requestId', 'secret', 'fingerprint', 'expiresAt'].every(key => typeof item[key] === 'string')
    && (item.inviterName === null || typeof item.inviterName === 'string')
    && typeof item.forOwnPhone === 'boolean'
}

export const usePendingJoin = () => {
  // load() also sets the key prefix and the Keychain access level.
  const credentials = useMonitorCredential()

  const load = async (): Promise<PendingJoin | null> => {
    await credentials.load()
    try {
      const stored = await SecureStorage.get(STORAGE_KEY)
      pendingJoin.value = isPendingJoin(stored) ? stored : null
    } catch {
      // Unreadable storage: nothing to resume.
    }
    return pendingJoin.value
  }

  const save = async (value: PendingJoin): Promise<void> => {
    pendingJoin.value = value
    await credentials.load()
    await SecureStorage.set(STORAGE_KEY, value as unknown as Record<string, unknown>)
  }

  const clear = async (): Promise<void> => {
    pendingJoin.value = null
    await credentials.load()
    await SecureStorage.remove(STORAGE_KEY)
  }

  return { pendingJoin: readonly(pendingJoin), load, save, clear }
}

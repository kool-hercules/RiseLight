import { Capacitor } from '@capacitor/core'
import { SecureStorage } from '@aparajita/capacitor-secure-storage'
import type { DeviceCredential, SignInProvider, SignInStart } from '../types/monitor'
import { getSignInProviders, startSignIn } from '../utils/monitorApi'
import { randomSecret } from '../utils/monitorSecurity'
import { isSignInUrl } from '../utils/signIn'
import { useMonitorCredential } from './useMonitorCredential'

// Leaving for Google or Apple, and what has to be here when the browser comes
// back (pages/sign-in.vue). The secret stays on this device: without it, a
// sign-in somebody else began can't be finished here.

const STORAGE_KEY = 'riselight-sign-in-v1'
/** As long as the server keeps it. */
const LASTS_MS = 10 * 60_000

export interface PendingSignIn {
  provider: SignInProvider
  /** Becomes this device's credential, unless this connects an account. */
  secret: string
  /** The linked device that connects its account; null to link this one. */
  deviceId: string | null
  startedAt: number
  /** Once the provider has answered. Kept, so that a reload can finish. */
  completion?: string
}

const isPending = (value: unknown): value is PendingSignIn => {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return (item.provider === 'google' || item.provider === 'apple') && typeof item.secret === 'string'
    && (item.deviceId === null || typeof item.deviceId === 'string') && typeof item.startedAt === 'number'
    && (item.completion === undefined || typeof item.completion === 'string')
}

/** The app gets a sign-in of its own; until then it links with codes. */
export const canSignInHere = (): boolean => !Capacitor.isNativePlatform()

export const useAccountSignIn = () => {
  // load() also sets the key prefix and the Keychain access level.
  const credentials = useMonitorCredential()

  const load = async (): Promise<PendingSignIn | null> => {
    await credentials.load()
    try {
      const stored = await SecureStorage.get(STORAGE_KEY)
      return isPending(stored) && Date.now() - stored.startedAt < LASTS_MS ? stored : null
    } catch {
      return null
    }
  }
  const save = async (value: PendingSignIn): Promise<void> => {
    await credentials.load()
    await SecureStorage.set(STORAGE_KEY, value as unknown as Record<string, unknown>)
  }
  const clear = async (): Promise<void> => {
    await credentials.load()
    await SecureStorage.remove(STORAGE_KEY).catch(() => undefined)
  }

  /** None where there is no answer: codes still work. */
  const providers = async (): Promise<SignInProvider[]> => canSignInHere() ? await getSignInProviders().catch(() => []) : []

  /** Goes to the provider, or answers with who should connect first. */
  const begin = async (
    provider: SignInProvider, notListed = false, go: (url: string) => void = url => window.location.assign(url)
  ): Promise<Extract<SignInStart, { status: 'start_elsewhere' }>['people'] | null> => {
    await credentials.load()
    const linked = credentials.credential.value as DeviceCredential | null
    const secret = randomSecret()
    const started = await startSignIn(provider, secret, linked, notListed)
    if (started.status === 'start_elsewhere') return started.people
    if (!isSignInUrl(provider, started.url)) throw new Error('Unexpected sign-in address')
    // Before leaving: without it, coming back would lead nowhere.
    await save({ provider, secret, deviceId: linked?.deviceId ?? null, startedAt: Date.now() })
    go(started.url)
    return null
  }

  return { load, save, clear, providers, begin }
}

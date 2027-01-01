import { readonly, ref, shallowRef } from 'vue'
import type { AccountConnected, ConnectedWithLess, DeviceCredential, SignedIn, SignInProblem } from '../types/monitor'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
import { connectAccount, disconnectAccount, finishSignIn, getAccount, MonitorApiError } from '../utils/monitorApi'
import { noteConnectedHere } from '../utils/newConnections'
import { deviceNameFor } from '../utils/signIn'
import { useAccountSignIn, type PendingSignIn } from './useAccountSignIn'
import { useMonitorCredential } from './useMonitorCredential'
import { useNurseries } from './useNurseries'
import { usePendingJoin } from './usePendingJoin'
import { isPhoneHere } from './useStartPage'

// Back from Google or Apple: finishes what this device began, and asks what
// only the person can answer.

export type ReturnStep =
  | 'loading' | 'joined' | 'family' | 'noFamily' | 'connected' | 'merge' | 'merged' | 'less' | 'offline' | 'problem'
/** 'elsewhere': this device began nothing. 'changed': its link is another one by now. */
export type ReturnProblem = SignInProblem | 'elsewhere' | 'changed' | 'another_account' | 'refused' | 'too_new'

export const useSignInReturn = () => {
  const signIn = useAccountSignIn()
  const credentials = useMonitorCredential()
  const step = ref<ReturnStep>('loading')
  const problem = ref<ReturnProblem | null>(null)
  const busy = ref(false)
  const pending = shallowRef<PendingSignIn | null>(null)
  const families = shallowRef<Extract<SignedIn, { status: 'choose_family' }>['families']>([])
  const merge = shallowRef<Extract<AccountConnected, { status: 'confirm_merge' }> | null>(null)
  const less = shallowRef<ConnectedWithLess | null>(null)
  const memberName = ref('')
  /** With 'too_new': from when this phone can. */
  const waitsUntil = ref<string | null>(null)
  let choice: { householdId?: string; confirmMemberId?: string } = {}

  const linkedNow = (): DeviceCredential | null => credentials.credential.value as DeviceCredential | null
  const fail = async (reason: ReturnProblem): Promise<void> => {
    problem.value = reason
    step.value = 'problem'
    await signIn.clear()
  }

  const tooNew = async (cause: unknown): Promise<boolean> => {
    if (!(cause instanceof MonitorApiError) || cause.reason !== 'too_new') return false
    waitsUntil.value = cause.until ?? null
    await fail('too_new')
    return true
  }

  const link = async (proof: { deviceSecret: string; completion: string }): Promise<void> => {
    const answer = await finishSignIn(proof, deviceNameFor(navigator, isPhoneHere()), choice.householdId)
    if (answer.status === 'choose_family') {
      families.value = answer.families
      step.value = 'family'
      return
    }
    if (answer.status === 'signed_in') {
      // Before anything is forgotten: asking again then gives the same device.
      await credentials.save(answer.credential)
      memberName.value = answer.memberName
      await usePendingJoin().clear().catch(() => undefined)
    }
    await signIn.clear()
    step.value = answer.status === 'signed_in' ? 'joined' : 'noFamily'
  }

  const connect = async (proof: { deviceSecret: string; completion: string }, linked: DeviceCredential): Promise<void> => {
    const answer = await connectAccount(proof, linked, choice.confirmMemberId)
    if (answer.status === 'confirm_merge') {
      merge.value = answer
      step.value = 'merge'
      return
    }
    if (answer.status === 'merged') {
      memberName.value = answer.name
      // The same device, with what that person may do.
      await credentials.save({ ...linked, role: answer.role })
      void useNurseries().refresh(linkedNow()).catch(() => undefined)
    } else noteConnectedHere()
    await signIn.clear()
    step.value = answer.status
  }

  const finish = async (): Promise<void> => {
    const now = pending.value
    if (busy.value || !now?.completion) return
    busy.value = true
    const linked = linkedNow()
    const proof = { deviceSecret: now.secret, completion: now.completion }
    try {
      if ((linked?.deviceId ?? null) !== now.deviceId) await fail('changed')
      else if (linked) await connect(proof, linked)
      else await link(proof)
    } catch (cause) {
      if (cause instanceof AlreadyInFamilyError) await fail('changed')
      else if (await tooNew(cause)) return
      else if (!(cause instanceof MonitorApiError) || cause.status === 429 || cause.status >= 500 || cause.status === 0) step.value = 'offline'
      else if (cause.entry) {
        less.value = cause.entry
        step.value = 'less'
      } else if (cause.reason === 'another_account') await fail('another_account')
      else if (cause.status === 410) {
        // Used up: by this very phone, if only the answer was lost.
        const done = linked && await getAccount(linked).then(({ connected }) => connected?.provider === now.provider, () => false)
        if (done) {
          noteConnectedHere()
          await signIn.clear()
          step.value = 'connected'
        } else await fail('expired')
      } else await fail('refused')
    } finally {
      busy.value = false
    }
  }

  /** `hash` as the server's redirect wrote it. False if there is nothing to do here. */
  const start = async (hash: string): Promise<boolean> => {
    const answer = new URLSearchParams(hash.replace(/^#/, ''))
    const [completion, refused] = [answer.get('c'), answer.get('e')]
    pending.value = await signIn.load()
    if (refused) {
      await fail(refused === 'cancelled' || refused === 'expired' ? refused : 'failed')
      return true
    }
    if (completion) {
      if (!pending.value) {
        await fail('elsewhere')
        return true
      }
      pending.value = { ...pending.value, completion }
      await signIn.save(pending.value).catch(() => undefined)
    }
    if (!pending.value?.completion) return false
    await finish()
    return true
  }

  const chooseFamily = (householdId: string): Promise<void> => {
    choice = { householdId }
    return finish()
  }
  const confirmMerge = (): Promise<void> => {
    choice = { confirmMemberId: merge.value?.into.memberId }
    return finish()
  }
  /** Takes the account from the entry with less access, and connects it here with the same sign-in. */
  const moveHere = async (): Promise<void> => {
    const linked = linkedNow()
    if (!linked || !less.value || busy.value) return
    busy.value = true
    try {
      await disconnectAccount(linked, less.value.memberId)
    } catch (cause) {
      if (await tooNew(cause)) return
      // Disconnected already, perhaps by the try before this one.
      if (!(cause instanceof MonitorApiError && cause.reason === 'not_connected')) {
        step.value = 'offline'
        return
      }
    } finally {
      busy.value = false
    }
    await finish()
  }

  return {
    step: readonly(step), problem: readonly(problem), busy: readonly(busy), waitsUntil: readonly(waitsUntil), pending, families, merge, less, memberName: readonly(memberName),
    start, finish, chooseFamily, confirmMerge, moveHere, giveUp: signIn.clear
  }
}

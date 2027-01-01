import { computed, onBeforeUnmount, readonly, ref } from 'vue'
import type { DeviceCredential, InviteProblem } from '../types/monitor'
import { askToJoin, getPairingStatus, MonitorApiError } from '../utils/monitorApi'
import { AlreadyInFamilyError, UnreadableSetupError } from '../utils/alreadyInFamily'
import { randomSecret } from '../utils/monitorSecurity'
import type { JoinInvite } from '../utils/joinInvite'
import { useFamilyInvites } from './useFamilyInvites'
import { useMonitorCredential } from './useMonitorCredential'
import { useMonitorFamily } from './useMonitorFamily'
import { useNurseries } from './useNurseries'
import { usePendingJoin } from './usePendingJoin'

// The invited person's side: spend the invitation on a request, wait for an
// approval that may take hours, and store the credential it brings.

export type JoinProblem = InviteProblem | 'declined' | 'unanswered'
/** 'checking': whether this device's own link still counts. 'unchecked': no answer so far. */
export type JoinStep = 'loading' | 'checking' | 'unchecked' | 'member' | 'nursery' | 'enter' | 'ready' | 'waiting' | 'joined' | 'problem'

/** Quick while they are likely watching for it, then easier on the server. */
export const joinPollDelay = (waitedMs: number): number => {
  if (waitedMs < 2 * 60_000) return 6_000
  if (waitedMs < 10 * 60_000) return 15_000
  return 60_000
}

/** Longer than this without an answer, and the screen says so. A late one still counts. */
export const SLOW_CHECK_MS = 15_000

export const useJoinFamily = () => {
  const credentials = useMonitorCredential()
  const pending = usePendingJoin()
  const nurseries = useNurseries()
  const step = ref<JoinStep>('loading')
  const invite = ref<JoinInvite | null>(null)
  const problem = ref<JoinProblem | null>(null)
  const error = ref<string | null>(null)
  const asking = ref(false)
  /** Approved, but another tab had joined a family by then. */
  const tooLate = ref(false)
  // One secret per invitation, so asking again after a lost answer gets the
  // same request back instead of "already used".
  let secret = randomSecret()
  /** The server has refused this link for good. Asking to join replaces it. */
  const ended = ref<string | null>(null)
  let looks = 0
  let slow: ReturnType<typeof setTimeout> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let waitingSince = 0
  let checking = false
  let disposed = false
  // Bumped when the request is given up or replaced, so an answer still in
  // flight for it is ignored.
  let generation = 0

  const stopPolling = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
  }

  const schedule = (): void => {
    stopPolling()
    // Hidden pages don't poll; coming back checks at once.
    if (disposed || step.value !== 'waiting' || document.visibilityState !== 'visible') return
    timer = setTimeout(() => { void check() }, joinPollDelay(Date.now() - waitingSince))
  }

  const fail = async (reason: JoinProblem): Promise<void> => {
    stopPolling()
    invite.value = null
    problem.value = reason
    step.value = 'problem'
    await pending.clear().catch(() => undefined)
  }

  const check = async (): Promise<void> => {
    const request = pending.pendingJoin.value
    if (!request || checking || step.value !== 'waiting') return
    checking = true
    const current = generation
    try {
      const answer = await getPairingStatus(request.requestId, request.secret)
      if (current !== generation || disposed) return
      error.value = null
      if (answer.status === 'approved' && answer.credential) {
        await credentials.save(answer.credential)
        await pending.clear().catch(() => undefined)
        step.value = 'joined'
      } else if (answer.status === 'rejected') {
        await fail(answer.cancelled ? 'cancelled' : 'declined')
      } else if (answer.expired) {
        await fail('unanswered')
      }
    } catch (cause) {
      if (current !== generation || disposed) return
      if (cause instanceof AlreadyInFamilyError) {
        tooLate.value = true
        inFamily()
        await pending.clear().catch(() => undefined)
        return
      }
      // The request is gone for good; anything else (offline, busy, secure
      // storage locked) is worth another try, and approval keeps.
      if (cause instanceof MonitorApiError && cause.status === 404) await fail('unanswered')
      else error.value = 'Can’t check right now. Still trying.'
    } finally {
      checking = false
      schedule()
    }
  }

  const onVisible = (): void => {
    if (document.visibilityState === 'visible') void check()
    else stopPolling()
  }

  const wait = (): void => {
    problem.value = null
    error.value = null
    waitingSince = Date.now()
    step.value = 'waiting'
  }

  const showInvite = (next: JoinInvite | null): void => {
    if (next && (next.token !== invite.value?.token || next.code !== invite.value?.code)) secret = randomSecret()
    invite.value = next
    problem.value = null
    error.value = null
    step.value = next ? 'ready' : 'enter'
  }

  const isEnded = (): boolean => ended.value !== null && credentials.credential.value?.deviceId === ended.value

  /** True, and says so, if this device has a family already. */
  const inFamily = (): boolean => {
    const role = credentials.credential.value?.role
    if (role && isEnded()) return false
    if (role) step.value = role === 'monitor' ? 'nursery' : 'member'
    return role !== undefined
  }

  /** Asks whether this device's link still counts. False if there is no answer, or it is no longer wanted. */
  const hasAnswer = async (opened: JoinInvite, linked: DeviceCredential): Promise<boolean> => {
    const mine = ++looks
    invite.value = opened
    ended.value = null
    step.value = 'checking'
    if (slow) clearTimeout(slow)
    slow = setTimeout(() => { step.value = 'unchecked' }, SLOW_CHECK_MS)
    const access = await nurseries.checkAccess(linked)
    if (disposed || mine !== looks) return false
    clearTimeout(slow)
    if (access === 'refused') ended.value = linked.deviceId
    else if (access !== 'allowed') step.value = 'unchecked'
    return access === 'refused' || access === 'allowed'
  }

  /** Works out where this device stands, given an invitation it may have been opened with. */
  const start = async (opened: JoinInvite | null): Promise<void> => {
    document.addEventListener('visibilitychange', onVisible)
    // Unreadable: asking looks again, and says so.
    await credentials.recheck().catch(() => undefined)
    const linked = credentials.credential.value as DeviceCredential | null
    if (disposed) return
    // With no invitation in hand there is nothing to replace it with.
    if (opened && linked && linked.role !== 'monitor' && !await hasAnswer(opened, linked)) return
    if (inFamily()) {
      invite.value = null
      return
    }
    const waiting = await pending.load()
    if (disposed) return
    if (waiting) {
      // Reopening the link after asking lands here: its invitation is spent on
      // this very request. A different one is offered from the waiting screen.
      invite.value = opened
      wait()
      void check()
      return
    }
    showInvite(opened)
  }

  /** Another tab may have replaced it since: that link stays, and is the one in memory then. */
  const dropEnded = async (): Promise<void> => {
    if (!isEnded()) return
    let moved = false
    await credentials.clear().catch((cause: unknown) => {
      if (!(cause instanceof AlreadyInFamilyError)) throw new UnreadableSetupError()
      moved = true
    })
    nurseries.forget(moved)
    useMonitorFamily().forget()
    useFamilyInvites().forget()
  }

  const ask = async (name: string): Promise<void> => {
    const using = invite.value
    if (!using || asking.value || step.value !== 'ready') return
    asking.value = true
    error.value = null
    try {
      if (isEnded()) {
        // The screen may have been open for hours, and the family may have let this phone in again.
        const access = await nurseries.checkAccess(credentials.credential.value as DeviceCredential, { afresh: true })
        if (disposed || invite.value !== using) return
        if (access === 'allowed') ended.value = null
        else if (access !== 'refused') {
          error.value = 'Couldn’t check this phone’s access, so nothing has changed. Check your connection and try again.'
          return
        }
      }
      // Before the invitation is spent.
      await dropEnded()
      await credentials.recheck()
      if (inFamily()) return
      const accepted = await askToJoin(using, name, secret)
      invite.value = null
      try {
        await pending.save({
          requestId: accepted.requestId,
          secret,
          fingerprint: accepted.fingerprint,
          inviterName: accepted.inviterName ?? null,
          forOwnPhone: accepted.kind === 'device',
          expiresAt: accepted.expiresAt ?? new Date(Date.now() + 30 * 60_000).toISOString()
        })
      } catch {
        // Storage refused: it still works as long as this page stays open.
      }
      if (disposed) return
      wait()
      schedule()
    } catch (cause) {
      // Joining is never refused for the reasons that concern a room or an account.
      const reason = cause instanceof MonitorApiError ? cause.reason as InviteProblem | 'use_link' | undefined : undefined
      if (reason === 'use_link') error.value = (cause as Error).message
      else if (reason) await fail(reason)
      else if (cause instanceof UnreadableSetupError) error.value = cause.message
      else if (cause instanceof MonitorApiError && cause.status === 429) error.value = 'Too many tries. Wait a few minutes, then try again.'
      else if (cause instanceof MonitorApiError && cause.status > 0 && cause.status < 500) error.value = cause.message
      else error.value = 'Couldn’t reach RiseLight. Check your connection and try again.'
    } finally {
      asking.value = false
    }
  }

  /** Stops waiting. Whoever sent the invitation can still see the request. */
  const giveUp = async (): Promise<void> => {
    generation += 1
    stopPolling()
    const next = invite.value
    await pending.clear().catch(() => undefined)
    showInvite(next)
  }

  onBeforeUnmount(() => {
    disposed = true
    if (slow) clearTimeout(slow)
    stopPolling()
    document.removeEventListener('visibilitychange', onVisible)
  })

  return {
    step: readonly(step),
    problem: readonly(problem),
    error: readonly(error),
    asking: readonly(asking),
    tooLate: readonly(tooLate),
    request: pending.pendingJoin,
    hasAnotherInvite: computed(() => step.value === 'waiting' && invite.value !== null),
    forOwnPhone: computed(() => invite.value?.forOwnPhone === true),
    /** Asking gives up this device's own link, which has ended. */
    replacesEnded: computed(isEnded),
    byCode: computed(() => invite.value?.code !== undefined),
    start,
    tryAgain: () => start(invite.value),
    showInvite,
    ask,
    giveUp,
    checkNow: check
  }
}

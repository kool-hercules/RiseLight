import type { DeviceCredential } from '../types/monitor'

// The shape getPairingStatus() resolves to.
export type PairingStatus = {
  status: 'pending' | 'approved' | 'rejected'
  credential?: DeviceCredential
}

// Waits for the nursery to approve or reject a pairing request. One poll runs
// at a time; cancel() (leaving the page, leaving the family, starting over) is
// final for that poll, even when a status request is already in flight, so a
// late answer can never start saving a credential or reschedule after the user
// left; onApproved gets `stillWanted` to check after its own awaits. Polling
// gives up after `timeoutMs` so an unanswered request does not poll forever in
// the background, but asks once more first: timers stop while the app is in
// the background, so the deadline can pass with an approval waiting.

export const PAIRING_FIRST_POLL_MS = 1000
export const PAIRING_POLL_INTERVAL_MS = 2000
export const PAIRING_TIMEOUT_MS = 10 * 60_000

type TimerHandle = unknown

export type PairingPollOptions = {
  getStatus: () => Promise<PairingStatus>
  onApproved: (credential: DeviceCredential, stillWanted: () => boolean) => Promise<void> | void
  onRejected: () => void
  onTimeout: () => void
  onError: (cause: unknown) => void
  now?: () => number
  setTimer?: (callback: () => void, milliseconds: number) => TimerHandle
  clearTimer?: (handle: TimerHandle) => void
  timeoutMs?: number
}

export const createPairingPoll = (options: PairingPollOptions) => {
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((callback, milliseconds) => globalThis.setTimeout(callback, milliseconds))
  const clearTimer = options.clearTimer
    ?? (handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>))
  const timeoutMs = options.timeoutMs ?? PAIRING_TIMEOUT_MS

  let timer: TimerHandle | null = null
  // Finished: an answer arrived, it timed out or failed, or cancel().
  let cancelled = false
  // cancel() only: the user no longer wants this pairing.
  let abandoned = false
  let deadline = 0

  const schedule = (milliseconds: number): void => {
    timer = setTimer(() => {
      timer = null
      void tick()
    }, milliseconds)
  }

  const tick = async (): Promise<void> => {
    if (cancelled) {
      return
    }
    const expired = now() >= deadline

    let status: PairingStatus
    try {
      status = await options.getStatus()
    } catch (cause) {
      if (!cancelled) {
        cancelled = true
        options.onError(cause)
      }
      return
    }
    if (cancelled) {
      return
    }

    if (status.status === 'approved' && status.credential) {
      cancelled = true
      try {
        await options.onApproved(status.credential, () => !abandoned)
      } catch (cause) {
        // Not for an attempt the user already left: it could clobber a newer one.
        if (!abandoned) options.onError(cause)
      }
      return
    }
    if (status.status === 'rejected') {
      cancelled = true
      options.onRejected()
      return
    }
    if (expired) {
      cancelled = true
      options.onTimeout()
      return
    }
    schedule(PAIRING_POLL_INTERVAL_MS)
  }

  const start = (): void => {
    deadline = now() + timeoutMs
    schedule(PAIRING_FIRST_POLL_MS)
  }

  const cancel = (): void => {
    cancelled = true
    abandoned = true
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }

  return { start, cancel, isActive: () => !cancelled }
}

export type PairingPoll = ReturnType<typeof createPairingPoll>

import { describe, expect, it, vi } from 'vitest'
import type { DeviceCredential } from '../types/monitor'
import {
  createPairingPoll,
  PAIRING_FIRST_POLL_MS,
  PAIRING_POLL_INTERVAL_MS,
  type PairingStatus
} from '../utils/pairingPoll'

const credential: DeviceCredential = {
  deviceId: 'viewer', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Parent'
} as DeviceCredential

// Manual timers: run() fires whatever is due, then lets the async tick settle.
const harness = (statuses: Array<PairingStatus | Error>, timeoutMs = 60_000) => {
  let time = 0
  const timers = new Map<number, { at: number; callback: () => void }>()
  let nextId = 1
  const callbacks = {
    getStatus: vi.fn(async () => {
      const next = statuses.shift() ?? { status: 'pending' as const }
      if (next instanceof Error) throw next
      return next
    }),
    onApproved: vi.fn(),
    onRejected: vi.fn(),
    onTimeout: vi.fn(),
    onError: vi.fn()
  }
  const poll = createPairingPoll({
    ...callbacks,
    timeoutMs,
    now: () => time,
    setTimer: (callback, milliseconds) => {
      const id = nextId++
      timers.set(id, { at: time + milliseconds, callback })
      return id
    },
    clearTimer: handle => {
      timers.delete(handle as number)
    }
  })
  const advance = async (milliseconds: number) => {
    time += milliseconds
    for (const [id, timer] of [...timers]) {
      if (timer.at <= time) {
        timers.delete(id)
        timer.callback()
      }
    }
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
  }
  return { poll, advance, timers, ...callbacks }
}

describe('pairing poll', () => {
  it('polls until approved, then hands over the credential once', async () => {
    const h = harness([{ status: 'pending' }, { status: 'approved', credential }])
    h.poll.start()
    await h.advance(PAIRING_FIRST_POLL_MS)
    await h.advance(PAIRING_POLL_INTERVAL_MS)
    expect(h.onApproved).toHaveBeenCalledWith(credential, expect.any(Function))
    expect(h.timers.size).toBe(0)
    expect(h.poll.isActive()).toBe(false)
  })

  it('stops on rejection', async () => {
    const h = harness([{ status: 'rejected' }])
    h.poll.start()
    await h.advance(PAIRING_FIRST_POLL_MS)
    expect(h.onRejected).toHaveBeenCalledTimes(1)
    expect(h.timers.size).toBe(0)
  })

  it('gives up after the timeout instead of polling forever', async () => {
    const h = harness([], 10_000)
    h.poll.start()
    for (let elapsed = 0; elapsed < 20_000; elapsed += 1000) {
      await h.advance(1000)
    }
    expect(h.onTimeout).toHaveBeenCalledTimes(1)
    expect(h.timers.size).toBe(0)
    const calls = h.getStatus.mock.calls.length
    await h.advance(10_000)
    expect(h.getStatus).toHaveBeenCalledTimes(calls)
  })

  it('asks once more when the deadline passed while timers were paused, and takes a waiting approval', async () => {
    const h = harness([{ status: 'pending' }, { status: 'approved', credential }], 10_000)
    h.poll.start()
    await h.advance(PAIRING_FIRST_POLL_MS)
    // Backgrounded: the next timer only runs long after the deadline.
    await h.advance(60_000)
    expect(h.getStatus).toHaveBeenCalledTimes(2)
    expect(h.onApproved).toHaveBeenCalledTimes(1)
    expect(h.onTimeout).not.toHaveBeenCalled()
  })

  it('times out after that last ask if the request is still pending', async () => {
    const h = harness([{ status: 'pending' }, { status: 'pending' }], 10_000)
    h.poll.start()
    await h.advance(PAIRING_FIRST_POLL_MS)
    await h.advance(60_000)
    expect(h.getStatus).toHaveBeenCalledTimes(2)
    expect(h.onTimeout).toHaveBeenCalledTimes(1)
    expect(h.timers.size).toBe(0)
  })

  it('tells onApproved when the user cancelled while it was still saving', async () => {
    const h = harness([{ status: 'approved', credential }])
    let wanted: (() => boolean) | null = null
    let saved!: () => void
    h.onApproved.mockImplementationOnce((_credential: DeviceCredential, stillWanted: () => boolean) => {
      wanted = stillWanted
      return new Promise<void>(resolve => { saved = resolve })
    })
    h.poll.start()
    await h.advance(PAIRING_FIRST_POLL_MS)
    expect(wanted!()).toBe(true)
    h.poll.cancel()
    expect(wanted!()).toBe(false)
    saved()
  })

  it('does not report a save failure from an attempt the user already cancelled', async () => {
    const h = harness([{ status: 'approved', credential }])
    let failSave!: (cause: Error) => void
    h.onApproved.mockImplementationOnce(() => new Promise<void>((_, reject) => { failSave = reject }))
    h.poll.start()
    await h.advance(PAIRING_FIRST_POLL_MS)
    h.poll.cancel()
    failSave(new Error('secure storage unavailable'))
    await h.advance(0)
    expect(h.onError).not.toHaveBeenCalled()
  })

  it('a status that arrives after cancel is ignored and nothing is rescheduled', async () => {
    let answer!: (status: PairingStatus) => void
    const h = harness([])
    h.getStatus.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    h.poll.start()
    await h.advance(PAIRING_FIRST_POLL_MS)
    h.poll.cancel()
    answer({ status: 'approved', credential })
    await h.advance(0)
    expect(h.onApproved).not.toHaveBeenCalled()
    expect(h.timers.size).toBe(0)
  })

  it('cancel before the first poll stops it outright', async () => {
    const h = harness([])
    h.poll.start()
    h.poll.cancel()
    await h.advance(60_000)
    expect(h.getStatus).not.toHaveBeenCalled()
  })

  it('reports a failed status request once and stops', async () => {
    const h = harness([new Error('offline')])
    h.poll.start()
    await h.advance(PAIRING_FIRST_POLL_MS)
    expect(h.onError).toHaveBeenCalledTimes(1)
    expect(h.timers.size).toBe(0)
  })

  it('reports a failure while saving the approved credential', async () => {
    const h = harness([{ status: 'approved', credential }])
    h.onApproved.mockRejectedValueOnce(new Error('secure storage unavailable'))
    h.poll.start()
    await h.advance(PAIRING_FIRST_POLL_MS)
    expect(h.onError).toHaveBeenCalledTimes(1)
  })
})

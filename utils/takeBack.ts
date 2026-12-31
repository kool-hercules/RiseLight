import type { DeviceCredential } from '../types/monitor'
import { decideNurseryClaim, MonitorApiError } from './monitorApi'

// A phone that stops asking an iPad tells it so, and tries again when that
// fails. Kept outside the screen, which may be closed and opened meanwhile: the
// same code can be scanned again, and finds that very request.

const TRIES = 3
const AGAIN_MS = 5_000
/** How long a new try waits for a call that is on its way, so that it can't arrive after it. */
const LAST_CALL_MS = 4_000

interface TakenBack { code: string | null; call: Promise<unknown> }
const under = new Map<string, TakenBack>()

export const takeBack = async (id: string, code: string | null, credential: DeviceCredential): Promise<void> => {
  const mine: TakenBack = { code, call: Promise.resolve() }
  under.set(id, mine)
  for (let tried = 0; tried < TRIES; tried++) {
    if (tried) await new Promise(resolve => setTimeout(resolve, AGAIN_MS))
    if (under.get(id) !== mine) return
    const call = decideNurseryClaim(id, 'reject', credential)
    mine.call = call.catch(() => undefined)
    try {
      await call
      break
    } catch (cause) {
      // Over already, or not this phone's to end.
      if (cause instanceof MonitorApiError && cause.status > 0 && cause.status < 500) break
    }
  }
  if (under.get(id) === mine) under.delete(id)
}

export const isTakenBack = (id: string): boolean => under.has(id)

/** That code is used again after all: its request is wanted. */
export const wantAgain = async (code: string): Promise<void> => {
  const calls: Promise<unknown>[] = []
  for (const [id, item] of under) {
    if (item.code !== code) continue
    under.delete(id)
    calls.push(item.call)
  }
  if (calls.length) await Promise.race([Promise.all(calls), new Promise(resolve => setTimeout(resolve, LAST_CALL_MS))])
}

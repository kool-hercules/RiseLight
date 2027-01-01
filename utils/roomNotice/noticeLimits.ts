import { createAllowance } from './allowance'
import type { LoudSound } from './loudRule'

// When a room is worth a notification, so that they never pile up. For sound as in
// the iPhone app (LoudAlerts.swift): once, once more if it is still loud after 5 minutes, then
// for crying at most every half hour, and for other noise only after 5 calm minutes.
// Crying that starts anew is always told, however much was told before (allowance.ts).
// Movement at most every half hour, as a sleeping child moves all night, and
// not when the parent was just told of a sound.

export type Notice = 'sound' | 'motion'

const REMIND_AFTER = 300
const CALM = 300
const CRYING_AGAIN_AFTER = 1800
const APART = 60
const MOTION_AGAIN_AFTER = 1800
const MOTION_AFTER_SOUND = 300

interface Spell { toldAt: number | null; times: number; last: number }
const fresh = (): Spell => ({ toldAt: null, times: 0, last: -Infinity })

export const createNoticeLimits = (allowance = createAllowance()) => {
  /** Any sound, crying too. */
  let any = fresh()
  let crying = fresh()
  let lastSound = -Infinity
  let lastMotion = -Infinity

  const goesOn = (spell: Spell, now: number): Spell => ({ ...(now - spell.last >= CALM ? fresh() : spell), last: now })
  const told = (spell: Spell, now: number): Spell => ({ ...spell, toldAt: now, times: spell.times + 1 })

  const sound = (heard: LoudSound, now: number): boolean => {
    any = goesOn(any, now)
    if (heard === 'crying') crying = goesOn(crying, now)
    if (now - lastSound < APART) return false
    const spell = heard === 'crying' ? crying : any
    if (spell.toldAt !== null) {
      if (spell.times === 1 ? now - spell.toldAt < REMIND_AFTER : heard !== 'crying' || now - spell.toldAt < CRYING_AGAIN_AFTER) return false
    }
    if (!allowance.take(heard)) return false
    lastSound = now
    any = told(any, now)
    if (heard === 'crying') crying = told(crying, now)
    return true
  }

  return {
    /** Once a second, with what is there now. `now` in seconds. */
    look: (heard: LoudSound | null, moves: boolean, now: number): Notice | null => {
      if (heard && sound(heard, now)) return 'sound'
      if (!moves || now - lastMotion < MOTION_AGAIN_AFTER || now - lastSound < MOTION_AFTER_SOUND || !allowance.take('motion')) return null
      lastMotion = now
      return 'motion'
    },
    /** A phone watches: its parent sees for themselves. What is still loud after that is told again. */
    startAfresh: (): void => { [any, crying] = [fresh(), fresh()] },
    /** The last sound reached nobody. Crying that goes on is tried again after 5 minutes. */
    untold: (): void => { crying = { ...fresh(), last: crying.last } }
  }
}

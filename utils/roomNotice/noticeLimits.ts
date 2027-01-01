import { createAllowance } from './allowance'
import type { LoudSound } from './loudRule'

// When a room is worth a notification, so that they never pile up. For sound as in
// the iPhone app (LoudAlerts.swift): once, once more if it is still loud after 5 minutes, and
// then only after 5 calm minutes. But crying goes on being told: nobody hears this room, so
// after 10 minutes, and then every 15, until somebody opens it or it has been calm.
// Crying that starts anew is always told, however much was told before (allowance.ts).
// Movement at most every half hour, as a sleeping child moves all night, and
// not when the parent was just told of a sound.

export type Notice = 'sound' | 'motion'

const REMIND_AFTER = 300
const CALM = 300
/** For crying, also the third time. Later: */
const CRYING_AGAIN_AFTER = 900
/** What reached nobody is tried again after a minute (APART), so often. Then it waits as if it had been told. */
const TRIES_AGAIN = 3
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
  /** How things were before the last sound was told. */
  let before: { heard: LoudSound; any: Spell; crying: Spell } | null = null
  let triedAgain = 0
  let failed = false
  /** It didn't get as far as our server. */
  let cutOff = false
  /** The internet came back since the last sound was told, perhaps while that was still being tried. */
  let returned = false

  const goesOn = (spell: Spell, now: number): Spell => ({ ...(now - spell.last >= CALM ? fresh() : spell), last: now })
  const told = (spell: Spell, now: number): Spell => ({ ...spell, toldAt: now, times: spell.times + 1 })

  /** As if the last sound had never been told. */
  const takeBack = (): void => {
    if (!before) return
    allowance.giveBack(before.heard)
    any = { ...before.any, last: any.last }
    crying = { ...before.crying, last: crying.last }
    before = null
  }

  const sound = (heard: LoudSound, now: number): boolean => {
    any = goesOn(any, now)
    if (heard === 'crying') crying = goesOn(crying, now)
    if (now - lastSound < APART) return false
    const spell = heard === 'crying' ? crying : any
    if (spell.toldAt !== null) {
      const again = spell.times === 1 || (heard === 'crying' && spell.times === 2) ? REMIND_AFTER : heard === 'crying' ? CRYING_AGAIN_AFTER : Infinity
      if (now - spell.toldAt < again) return false
    }
    if (!allowance.take(heard)) return false
    if (!failed) triedAgain = 0
    failed = cutOff = returned = false
    before = { heard, any, crying }
    lastSound = now
    any = told(any, now)
    if (heard === 'crying') crying = told(crying, now)
    return true
  }

  const backOnline = (): void => {
    returned = true
    if (!cutOff) return
    cutOff = returned = false
    triedAgain = 0
    takeBack()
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
    startAfresh: (): void => {
      [any, crying] = [fresh(), fresh()]
      before = null
    },
    /** The last sound reached nobody. If it goes on it is tried again after a minute, a few times. `noAnswer`: nor our server. */
    untold: (noAnswer = false): void => {
      failed = true
      cutOff = noAnswer
      if (noAnswer && returned) return backOnline()
      if (!before || triedAgain === TRIES_AGAIN) return
      triedAgain++
      takeBack()
    },
    /** The internet is back: what it kept from our server is told now, if it still goes on. */
    backOnline
  }
}

import { createHmac, randomUUID } from 'node:crypto'
import { getStore } from '@netlify/blobs'
import { keepTrying, type Later } from './connection'
import { before } from './rooms'

// When anything about a family last began to change, kept in Netlify Blobs: a
// place that can be asked every minute without waking the scale-to-zero
// database. A pass (nurseryPass.ts) counts only while its family's mark is the
// one it was made with.
//
// The mark is written before the change, so that nothing that goes wrong after
// it can hide the change. For as long as the change may still be under way,
// every answer comes from the database, and no pass from that time counts
// later. Of two changes at once either mark may stay: both are new.
//
// A mark that is missing, or can't be read in time, also means the database.
// If it can't be written it is tried again after the response; only if that
// fails too does the end of the pass, an hour at most, make up for it. Until then
// a removed phone goes on hearing how the iPads are: on or off, camera and last
// seen, but no stream, token or name. Other parents' open pages miss the change
// too: a new device isn't told of, and a replaced iPad shows as off, until a tap
// or opening the page again. Where an iPad was in LiveKit and removing somebody
// moved its room, the next look notices.

/** Twice as long as Netlify lets a function run: by then the change is saved, or never will be. */
export const SETTLED_AFTER_MS = 2 * 60_000
const LIMIT_MS = 1_500
const ATTEMPTS = 2

export interface Marks {
  read: (key: string) => Promise<string | null>
  write: (key: string, mark: string) => Promise<unknown>
}

let forTests: Marks | null = null
export const useMarksForTests = (marks: Marks | null): void => { forTests = marks }

const nameFor = (what: string, value: string): string => {
  const pepper = process.env.CREDENTIAL_PEPPER
  if (!pepper) throw new Error('Missing CREDENTIAL_PEPPER')
  return createHmac('sha256', pepper).update(`riselight family mark v1 ${what} ${value}`).digest('hex')
}
/** Says nothing about the family to whoever sees the store. */
const keyOf = (householdId: string): string => nameFor('family', householdId.toLowerCase())

let missed = false
/** Null where there are no Blobs, as in a test: then the database is always asked. */
const marks = (): Marks | null => {
  if (forTests) return forTests
  if (!process.env.NETLIFY_BLOBS_CONTEXT && !(globalThis as { netlifyBlobsContext?: unknown }).netlifyBlobsContext) {
    if (process.env.DATABASE_URL && !missed) report('finding Netlify Blobs', new Error('Every look needs the database'))
    missed = true
    return null
  }
  // One for each database, and so shared by every deploy that changes the same one, previews too.
  const store = getStore({ name: `family-marks-${nameFor('database', process.env.DATABASE_URL ?? '').slice(0, 24)}`, consistency: 'strong' })
  return {
    read: key => store.get(key, { type: 'text' }),
    write: (key, mark) => store.set(key, mark)
  }
}

const report = (what: string, error: unknown): void =>
  console.error(`Family mark: ${what} failed`, error instanceof Error ? error.message : 'Unknown error')

const write = async (to: Marks, householdId: string): Promise<void> => {
  await before(Date.now() + LIMIT_MS, to.write(keyOf(householdId), `${Date.now()}.${randomUUID()}`))
}

/**
 * Call it before saving any change to a family's rooms, devices, people, roles
 * or accounts: everything GET /nurseries tells, and who may ask it. Never throws.
 */
export const familyChanges = async (householdId: string, later: Later = {}): Promise<void> => {
  try {
    const to = marks()
    if (!to) return
    for (let attempt = 1; ; attempt++) {
      try {
        return await write(to, householdId)
      } catch (error) {
        if (attempt < ATTEMPTS) continue
        report('writing it', error)
        later.waitUntil?.(keepTrying(() => write(to, householdId)))
        return
      }
    }
  } catch (error) {
    report('opening the store', error)
  }
}

/** The family's mark, if nothing can be changing any more. Null means: ask the database. Never throws. */
export const settledMark = async (householdId: string, later: Later = {}): Promise<string | null> => {
  try {
    const from = marks()
    if (!from) return null
    const mark = await before(Date.now() + LIMIT_MS, from.read(keyOf(householdId)))
    if (mark === null) {
      // The family's first. Should it replace one of a change just now, it is as new as that.
      later.waitUntil?.(write(from, householdId).catch(error => report('writing the first', error)))
      return null
    }
    return Date.now() - Number(mark.split('.')[0]) >= SETTLED_AFTER_MS ? mark : null
  } catch (error) {
    report('reading it', error)
    return null
  }
}

import type { Marks } from '../../netlify/functions/_lib/familyMark'

/** Netlify Blobs for a test. `first`: what every family has that nothing changed in yet. */
export const fakeMarks = (first: string | null = '1000.long-ago') => {
  const kept = new Map<string, string>()
  return {
    kept,
    read: async key => kept.get(key) ?? first,
    write: async (key, mark) => { kept.set(key, mark) }
  } satisfies Marks & { kept: Map<string, string> }
}

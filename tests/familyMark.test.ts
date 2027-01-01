import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BlobsServer } from '@netlify/blobs/server'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { familyChanges, settledMark, SETTLED_AFTER_MS, useMarksForTests } from '../netlify/functions/_lib/familyMark'
import { fakeMarks } from './helpers/fakeMarks'

// With the real client, against Netlify's own stand-in for its store.

const token = 'local'
let directory: string
let server: BlobsServer
let address: string
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'riselight-marks-'))
  server = new BlobsServer({ directory, token })
  address = `http://127.0.0.1:${(await server.start()).port}`
})
afterAll(async () => {
  await server.stop()
  await rm(directory, { recursive: true, force: true })
})
beforeEach(() => {
  vi.stubEnv('CREDENTIAL_PEPPER', 'integration-test-pepper-with-enough-entropy')
  vi.stubEnv('DATABASE_URL', 'postgres://one')
  vi.stubEnv('NETLIFY_BLOBS_CONTEXT', Buffer.from(JSON.stringify({ edgeURL: address, uncachedEdgeURL: address, siteID: 'site', token, primaryRegion: 'us-east-2' })).toString('base64'))
})
afterEach(() => {
  useMarksForTests(null)
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})
/** Everything that goes on after the response. */
const later = () => {
  const work: Promise<unknown>[] = []
  return { waitUntil: (more: Promise<unknown>) => { work.push(more) }, done: () => Promise.all(work) }
}
const muchLater = () => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + SETTLED_AFTER_MS + 1_000)

it('gives a family a first mark, which counts once it is settled, until the next change', async () => {
  const family = randomUUID()
  const first = later()
  expect(await settledMark(family, first)).toBeNull()
  await first.done()
  expect(await settledMark(family)).toBeNull()
  muchLater()
  const mark = await settledMark(family)
  expect(mark).toMatch(/^\d+\.[0-9a-f-]{36}$/)
  expect(await settledMark(family.toUpperCase())).toBe(mark)
  await familyChanges(family)
  expect(await settledMark(family)).toBeNull()
  muchLater()
  const next = await settledMark(family)
  expect(next).not.toBeNull()
  expect(next).not.toBe(mark)
})

it('keeps the marks of each database apart', async () => {
  const family = randomUUID()
  await familyChanges(family)
  muchLater()
  expect(await settledMark(family)).not.toBeNull()
  vi.stubEnv('DATABASE_URL', 'postgres://two')
  expect(await settledMark(family)).toBeNull()
})

it('says that it doesn’t know, and never throws, while the store can’t be reached', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const family = randomUUID()
  vi.stubEnv('NETLIFY_BLOBS_CONTEXT', Buffer.from(JSON.stringify({ edgeURL: 'http://127.0.0.1:1', uncachedEdgeURL: 'http://127.0.0.1:1', siteID: 'site', token })).toString('base64'))
  expect(await settledMark(family)).toBeNull()
  await expect(familyChanges(family)).resolves.toBeUndefined()
  // Nothing in the logs says whose.
  expect(error).toHaveBeenCalled()
  expect(JSON.stringify(error.mock.calls)).not.toContain(family)
}, 10_000)

it('says that it doesn’t know where there are no Blobs at all', async () => {
  vi.stubEnv('NETLIFY_BLOBS_CONTEXT', '')
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  expect(await settledMark(randomUUID())).toBeNull()
  await familyChanges(randomUUID())
  expect(error).toHaveBeenCalledTimes(1)
})

it('reads from the store itself, not from a copy near by that may be a minute old', async () => {
  const family = randomUUID()
  await familyChanges(family)
  muchLater()
  const mark = await settledMark(family)
  expect(mark).not.toBeNull()
  // Nobody answers where copies are kept.
  vi.stubEnv('NETLIFY_BLOBS_CONTEXT', Buffer.from(JSON.stringify({ edgeURL: 'http://127.0.0.1:1', uncachedEdgeURL: address, siteID: 'site', token, primaryRegion: 'us-east-2' })).toString('base64'))
  expect(await settledMark(family)).toBe(mark)
})

it('trusts no mark for two whole minutes, twice what a function may take', async () => {
  const marks = fakeMarks()
  useMarksForTests(marks)
  const family = randomUUID()
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  await familyChanges(family)
  clock.mockReturnValue(start + 119_999)
  expect(await settledMark(family)).toBeNull()
  clock.mockReturnValue(start + 120_000)
  expect(await settledMark(family)).toBe([...marks.kept.values()][0])
})

it('tries twice to write before the change is saved', async () => {
  const marks = fakeMarks()
  const write = vi.fn(marks.write).mockRejectedValueOnce(new Error('unavailable'))
  useMarksForTests({ ...marks, write })
  await familyChanges(randomUUID())
  expect(write).toHaveBeenCalledTimes(2)
  expect(marks.kept.size).toBe(1)
})

it('holds a change up for 3 seconds at most when the store doesn’t answer', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.useFakeTimers()
  useMarksForTests({ ...fakeMarks(), write: () => new Promise(() => undefined) })
  const done = vi.fn()
  void familyChanges(randomUUID()).then(done)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(done).toHaveBeenCalled()
})

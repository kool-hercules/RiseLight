import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { deal, listed } from '../scripts/ci/deal-browser-tests.mjs'
import { IOS_INPUTS, nameOf, proves, trusted } from '../scripts/ci/passed-before.mjs'

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8')

test('every browser test is dealt once, and evenly', () => {
  const tests = Array.from({ length: 1168 }, (_, index) => `[webkit] › some.spec.ts:${index}:1 › test ${index}`)
  for (const hands of [1, 7, 14]) {
    const dealt = Array.from({ length: hands }, (_, index) => deal(tests, index + 1, hands))
    expect(dealt.flat().sort()).toEqual([...tests].sort())
    expect(Math.max(...dealt.map(hand => hand.length)) - Math.min(...dealt.map(hand => hand.length))).toBeLessThanOrEqual(1)
  }
  for (const [hand, hands] of [[0, 3], [4, 3], [Number.NaN, 3], [1, Number.NaN]]) expect(() => deal(tests, hand!, hands!)).toThrow()
})

test('a list that was read wrongly is refused', () => {
  const list = (total: number) => `Listing tests:\n  [webkit] › a.spec.ts:1:1 › one\n  [webkit] › a.spec.ts:2:1 › two\nTotal: ${total} tests in 1 file\n`
  expect(listed(list(2))).toEqual(['[webkit] › a.spec.ts:1:1 › one', '[webkit] › a.spec.ts:2:1 › two'])
  expect(() => listed(list(3))).toThrow()
  expect(() => listed('')).toThrow()
})

test('the browser tests run in the image of the installed Playwright', () => {
  const { version } = JSON.parse(readFileSync('node_modules/@playwright/test/package.json', 'utf8')) as { version: string }
  expect(workflow).toMatch(new RegExp(`image: mcr\\.microsoft\\.com/playwright:v${version.replaceAll('.', '\\.')}-\\w+@sha256:[0-9a-f]{64}\\n`))
})

test('only a run of this repository proves anything', () => {
  const artifact = (over = {}, run = {}) => ({ name: 'passed-tree-1', expired: false, workflow_run: { id: 5, repository_id: 1, head_repository_id: 1, ...run }, ...over })
  expect(trusted([artifact()], 'passed-tree-1')).toHaveLength(1)
  for (const wrong of [artifact({ name: 'passed-tree-2' }), artifact({ expired: true }), artifact({ workflow_run: null }), artifact({}, { head_repository_id: 2 }), artifact({}, { repository_id: undefined, head_repository_id: undefined })]) {
    expect(trusted([wrong], 'passed-tree-1')).toEqual([])
  }
})

test('a whole tree passed only if its whole run did', () => {
  const green = { path: '.github/workflows/ci.yml', event: 'pull_request', status: 'completed', conclusion: 'success' }
  expect(proves('tree', green)).toBe(true)
  for (const over of [{ conclusion: 'failure' }, { conclusion: 'cancelled' }, { status: 'in_progress', conclusion: null }, { path: '.github/workflows/other.yml' }, { event: 'pull_request_target' }]) {
    expect(proves('tree', { ...green, ...over })).toBe(false)
  }
  // The app's proof is left by the build itself, whatever became of the other jobs.
  expect(proves('ios', { ...green, conclusion: 'failure' })).toBe(true)
  expect(proves('ios', { ...green, path: '.github/workflows/other.yml' })).toBe(false)
})

test('the names follow the files', () => {
  expect(nameOf('tree')).toBe(`passed-tree-${execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim()}`)
  expect(nameOf('ios')).toMatch(/^built-ios-[0-9a-f]{64}$/)
  // .npmrc counts as soon as there is one.
  for (const path of IOS_INPUTS) if (path !== '.npmrc') expect(existsSync(path), path).toBe(true)
})

// Runs one machine's hand of the browser tests:
//
//   node scripts/ci/deal-browser-tests.mjs 3/14
//
// Playwright's own --shard cuts its list into equal runs of neighbours, and the
// slow tests are neighbours (one spec, in WebKit), so one machine got most of
// them. Here the tests are dealt like cards, which spreads every spec over all
// machines with no timings to keep up to date. Every machine deals the same
// list, so together they run each test once; a hand that doesn't come back from
// Playwright exactly as dealt fails the job.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** The tests in what `playwright test --list` prints, one line each. */
export const listed = output => {
  const tests = output.split('\n').map(line => line.trim()).filter(line => line.startsWith('['))
  const total = Number(/^Total: (\d+) tests? in /m.exec(output)?.[1])
  if (!total || tests.length !== total || new Set(tests).size !== total) throw new Error(`Read ${tests.length} tests from a list of ${total}`)
  return tests
}

/** The tests of machine `hand` (from 1) of `hands`. */
export const deal = (tests, hand, hands) => {
  if (!(Number.isInteger(hand) && Number.isInteger(hands) && hand >= 1 && hand <= hands)) throw new Error(`No hand ${hand} of ${hands}`)
  return tests.filter((_, index) => index % hands === hand - 1)
}

const list = (...args) => listed(execFileSync('npx', ['playwright', 'test', '--list', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [hand, hands] = (process.argv[2] ?? '').split('/').map(Number)
  const all = list()
  const mine = deal(all, hand, hands)
  const file = '.output/browser-tests.txt'
  mkdirSync('.output', { recursive: true })
  writeFileSync(file, `${mine.join('\n')}\n`)
  const found = list(`--test-list=${file}`)
  if (found.join('\n') !== mine.join('\n')) throw new Error(`Playwright finds ${found.length} tests for the ${mine.length} dealt`)
  console.log(`${mine.length} of ${all.length} browser tests`)
  process.exit(spawnSync('npx', ['playwright', 'test', `--test-list=${file}`], { stdio: 'inherit' }).status ?? 1)
}

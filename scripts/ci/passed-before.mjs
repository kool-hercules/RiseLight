// Looks for proof that CI already did a piece of work, so that it isn't repeated:
//
//   node scripts/ci/passed-before.mjs tree    # all checks, for exactly these files
//   node scripts/ci/passed-before.mjs ios     # the iPhone app, from exactly these native files
//
// The proof is an artifact of an earlier CI run in this repository, named after a
// hash of the files themselves (see ci.yml). Writes `name` (what to call the proof)
// and `run` (the earlier run's address, or nothing) to GITHUB_OUTPUT. Whatever goes
// wrong, `run` stays empty and the work is done again.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// What the iPhone app is compiled from. The web pages are only copied into it, as
// files: the test job checks that on every run, without a Mac. CI itself is here
// too, so that a change to how the app is built builds it.
export const IOS_INPUTS = [
  'ios', 'capacitor.config.ts', 'nuxt.config.ts', 'package.json', 'package-lock.json', '.npmrc', '.nvmrc', '.github/workflows/ci.yml', 'scripts/ci/passed-before.mjs'
]

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()

export const nameOf = what => {
  if (what === 'tree') return `passed-tree-${git('rev-parse', 'HEAD^{tree}')}`
  if (what === 'ios') return `built-ios-${createHash('sha256').update(git('ls-tree', '-r', 'HEAD', '--', ...IOS_INPUTS)).digest('hex')}`
  throw new Error(`Unknown: ${what}`)
}

/** The artifacts that count: this name, still there, and not from a fork, whose workflow could say anything. */
export const trusted = (artifacts, name) => artifacts.filter(({ name: its, expired, workflow_run: run }) =>
  its === name && !expired && run?.id && run.repository_id && run.head_repository_id === run.repository_id)

/** Whether an earlier run proves the work. A whole tree passed only if the whole run did; the app was built once its own job says so. */
export const proves = (what, run) => run.path === '.github/workflows/ci.yml' &&
  ['pull_request', 'push', 'workflow_dispatch'].includes(run.event) &&
  (what === 'ios' || (run.status === 'completed' && run.conclusion === 'success'))

const main = async what => {
  const name = nameOf(what)
  appendFileSync(process.env.GITHUB_OUTPUT, `name=${name}\n`)
  const ask = async path => {
    const answer = await fetch(`${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}/actions/${path}`, {
      headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15_000)
    })
    if (!answer.ok) throw new Error(`GitHub answered ${answer.status} for ${path}`)
    return answer.json()
  }
  const { artifacts } = await ask(`artifacts?per_page=100&name=${name}`)
  for (const { workflow_run: { id } } of trusted(artifacts, name)) {
    const run = await ask(`runs/${id}`)
    if (!proves(what, run)) continue
    console.log(`${name}: done before, in ${run.html_url}`)
    appendFileSync(process.env.GITHUB_OUTPUT, `run=${run.html_url}\n`)
    return
  }
  console.log(`${name}: not done before`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main(process.argv[2]).catch(error => console.log(`::warning::Could not look for an earlier run, so the work is done again: ${error.message}`))
}

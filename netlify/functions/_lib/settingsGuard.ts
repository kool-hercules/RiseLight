import { settingsProblem, type DeployFacts } from '../../../scripts/lib/settings-guard.mjs'

let warned = false
/** What Netlify said of this deploy. A running function never changes deploys. */
let known: DeployFacts = null

/**
 * Throws if this deploy must not run with its settings: a preview or a local run with
 * the live database or LiveKit, or the live site with a test copy's. The rules, and why
 * they can't stop the live site by mistake, are in scripts/lib/settings-guard.mjs.
 * Without `deploy`, what an earlier call was told counts.
 */
export const refuseWrongSettings = (deploy: DeployFacts): void => {
  known = deploy ?? known
  const problem = settingsProblem(known, process.env)
  if (problem?.refuse) throw new Error(problem.text)
  if (problem && !warned) {
    warned = true
    console.error(problem.text)
  }
}

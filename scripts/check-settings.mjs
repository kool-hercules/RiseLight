// Runs before the site is built on Netlify, and stops the build if its settings belong
// to another copy of the site (scripts/lib/settings-guard.mjs). Changed settings only
// reach the functions with a new deploy, and a build that fails leaves the old deploy
// online, so this is where a slip is caught without anybody noticing. Anywhere else
// than on Netlify it does nothing: a build on a computer reaches no database.
import { settingsProblem } from './lib/settings-guard.mjs'

const problem = process.env.NETLIFY === 'true' ? settingsProblem({ context: process.env.CONTEXT }, process.env) : null
if (problem) console.error(problem.text)
if (problem?.refuse) process.exit(1)

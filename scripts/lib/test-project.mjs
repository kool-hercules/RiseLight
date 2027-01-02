// Gives the test copy's settings to its project on Netlify, and to no other.
//
// Netlify's own `env:import` isn't used: it prints every value, ends well when it did
// nothing, and without --site it takes the project the folder is linked to. There it would
// replace the live site's keys, CREDENTIAL_PEPPER included, which can't be read back.
// Here the project is always named, and four things have to say that it is the test one.
import { notTestValues } from './settings-guard.mjs'

/** Only such a name. The live site is not called that. */
export const TEST_PROJECT = /^riselight-test(-[a-z0-9]+)*$/
/** What a project may have besides what is in the file: taken away, so that the file is all there is. */
const REMOVABLE = /^(CREDENTIAL_PEPPER(_\w+)?|HOME_FAMILIES_LIMIT|\w+_HOUSEHOLDS)$/
/** In the file, but for others than the site. */
const NOT_FOR_NETLIFY = ['CONNECTION_PUBLIC_KEY', 'TEST_DEVICES_KEY']

export class Refused extends Error {}
/** All of them, as Netlify's own import says it. Fewer needs a paid plan. */
const SCOPES = ['builds', 'functions', 'runtime', 'post_processing']
const refuse = text => { throw new Refused(text) }

/** What the file holds for the site: its lines as they are, whatever the shell has set. */
export const settingsToSend = parsed => {
  const settings = Object.fromEntries(Object.entries(parsed).filter(([name, value]) => value && !NOT_FOR_NETLIFY.includes(name)))
  const wrong = notTestValues(settings)
  if (wrong.length) refuse(`These are not test values: ${wrong.join(', ')}. Nothing was sent.`)
  return settings
}

/**
 * The test project, or an error that says why this isn't it. `api` is netlifyApi() in
 * services/connection/scripts/netlify.mjs. Changes nothing.
 */
export const findTestProject = async (api, name, settings) => {
  if (!TEST_PROJECT.test(name ?? '')) refuse('The test project\'s name has to be riselight-test, or start with riselight-test-. Nothing was sent.')
  const { status, content: site } = await api('GET', `/sites/${name}.netlify.app`)
  if (status === 404) refuse(`There is no project called ${name}. Nothing was sent.`)
  if (!site?.id || !site.account_id) refuse(`Netlify answered ${status || 'nothing'}. Nothing was sent.`)
  if (site.name !== name) refuse('Netlify answered with another project. Nothing was sent.')
  if (site.build_settings?.repo_url || site.build_settings?.repo_path) refuse('This project is connected to a repository, and the test project never is. Nothing was sent.')
  const variable = key => `/accounts/${site.account_id}/env${key ? `/${key}` : ''}?site_id=${site.id}`

  const found = await api('GET', variable())
  if (!Array.isArray(found.content)) refuse(`Its settings could not be read (${found.status || 'no answer'}). Nothing was sent.`)
  const there = found.content.map(({ key }) => key)
  const strange = found.content.filter(({ key, is_secret, values }) =>
    (!(key in settings) && !REMOVABLE.test(key)) || is_secret || !Array.isArray(values) ||
    values.some(({ value }) => notTestValues({ [key]: value }).length > 0))
  if (strange.length) refuse(`This project has settings that no test copy has: ${strange.map(({ key }) => key).sort().join(', ')}. Nothing was sent.`)
  return { id: site.id, variable, there }
}

/** Makes the project's settings what the file says, and looks whether they are. */
export const sendSettings = async (api, name, settings, say = console.log) => {
  const { variable, there } = await findTestProject(api, name, settings)
  const failed = []
  for (const [key, value] of Object.entries(settings)) {
    const body = { key, scopes: SCOPES, values: [{ context: 'all', value }] }
    const { status } = there.includes(key) ? await api('PUT', variable(key), body) : await api('POST', variable(), [body])
    if (status < 200 || status > 299) failed.push(key)
  }
  for (const key of there.filter(key => !(key in settings))) {
    const { status } = await api('DELETE', variable(key))
    if (status < 200 || status > 299) failed.push(key)
  }
  // What Netlify says it has now, not what was asked for.
  const { content } = await api('GET', variable())
  const stored = Object.fromEntries((Array.isArray(content) ? content : []).map(({ key, values }) => [key, values]))
  for (const [key, value] of Object.entries(settings)) {
    if (stored[key]?.length !== 1 || stored[key][0].value !== value || stored[key][0].context !== 'all') failed.push(key)
  }
  failed.push(...Object.keys(stored).filter(key => !(key in settings)))
  if (failed.length) throw new Refused(`Not as they should be on ${name}: ${[...new Set(failed)].sort().join(', ')}. Run this again before you deploy.`)
  say(`${name} has these settings, and no others: ${Object.keys(settings).sort().join(', ')}. They count from its next deploy.`)
}

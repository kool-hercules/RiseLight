// What scripts/send-apple-push-key.mjs does, apart from the file, the sign-in and the screen.
import { createPrivateKey } from 'node:crypto'
import { said } from '../../services/connection/scripts/netlify.mjs'

export const KEY = 'APPLE_PUSH_KEY'
export const KEY_ID = 'APPLE_PUSH_KEY_ID'

/** The key's ID and the key in one line, or an error that says nothing of the content. */
export const readKeyFile = (name, text) => {
  const id = /^AuthKey_([A-Z0-9]{10})(?: ?\(\d+\))?\.p8$/.exec(name)?.[1]
  if (!id) throw new Error('The file must keep the name Apple gave it, like AuthKey_XXXXXXXXXX.p8: the key\'s ID is in it.')
  try {
    const key = createPrivateKey(text)
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error()
    return { id, key: key.export({ format: 'der', type: 'pkcs8' }).toString('base64') }
  } catch {
    throw new Error('That file is not a key from Apple.')
  }
}

/**
 * Sends both to Netlify, for production only. Throws, with what to do, unless Netlify confirms it.
 * `confirm` is asked last before that, with the key's ID and the names Netlify wouldn't look up
 * for the whole team: a file for signing in with Apple can have the same kind of name.
 */
export const storePushKey = async (netlify, site, { id, key }, confirm, alsoBuilds = false) => {
  const found = await netlify('GET', `/sites/${site}.netlify.app`)
  if (found.status === 404) throw new Error(`There is no Netlify site called ${site} here.`)
  if (!found.content?.id || !found.content.account_id) throw new Error(`The site: ${said(found.status)}. Nothing was changed.`)
  const team = name => `/accounts/${found.content.account_id}/env${name ? `/${name}` : ''}`
  const variable = name => `${team(name)}?site_id=${found.content.id}`

  for (const name of [KEY, KEY_ID]) {
    const { status } = await netlify('GET', variable(name))
    if (status >= 200 && status <= 299) throw new Error(`${name} already exists on Netlify. Nothing was changed.`)
    if (status !== 404) throw new Error(`${name}: ${said(status)}. Nothing was changed.`)
  }
  // Asked about a site, Netlify leaves out what is set for the whole team.
  const unknown = []
  for (const name of [KEY, KEY_ID]) {
    const { status } = await netlify('GET', team(name))
    if (status >= 200 && status <= 299) throw new Error(`${name} already exists on Netlify, for the whole team. Nothing was changed.`)
    if (status === 401 || status === 403) unknown.push(name)
    else if (status !== 404) throw new Error(`${name}, for the whole team: ${said(status)}. Nothing was changed.`)
  }
  if (!await confirm(id, unknown)) throw new Error('Nothing was sent.')

  const scopes = alsoBuilds ? ['builds', 'functions', 'runtime'] : ['functions']
  // Production only: deploy previews use the real database.
  const { status } = await netlify('POST', variable(), [[KEY, key, true], [KEY_ID, id, false]].map(([name, value, secret]) => (
    { key: name, scopes, is_secret: secret, values: [{ context: 'production', value }] }
  )))
  // Believe what Netlify says it stored, not what was asked for.
  const right = async (name, secret) => {
    const { content } = await netlify('GET', variable(name))
    const stored = Array.isArray(content?.scopes) ? content.scopes : []
    return stored.length === scopes.length && scopes.every(scope => stored.includes(scope)) && (!secret || content.is_secret === true) &&
      Array.isArray(content.values) && content.values.length > 0 && content.values.every(({ context }) => context === 'production')
  }
  if (status >= 200 && status <= 299 && await right(KEY, true) && await right(KEY_ID, false)) return

  const left = []
  for (const name of [KEY, KEY_ID]) {
    // Neither was there a moment ago, so what is there now is from here.
    await netlify('DELETE', variable(name))
    if ((await netlify('GET', variable(name))).status !== 404) left.push(name)
  }
  const plan = alsoBuilds ? '' : ' Limiting a value to Functions may need a paid Netlify plan. Adding --also-builds lets production builds (and what Netlify calls "runtime") read the key too: ask the owner first.'
  throw new Error(`Netlify did not confirm that the key is stored as a secret, for production and Functions only (${said(status)}). ${left.length
    ? `${left.join(' and ')} MAY STILL BE STORED. Remove it in Netlify's site settings, under environment variables.`
    : 'It was removed again.'}${plan}`)
}

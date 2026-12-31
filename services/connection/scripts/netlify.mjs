// Netlify's API with the sign-in already on this Mac, for the scripts that send it a key.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const API = 'https://api.netlify.com/api/v1'
export const NO_SIGN_IN = 'No Netlify sign-in was found in its settings file on this Mac. Netlify now keeps it in the keychain, where this script can\'t read it. Run this, then try again:\n  NETLIFY_USE_LEGACY_AUTH_STORAGE=1 netlify login'

/** Where Netlify's tool keeps its sign-in, if it was told not to use the Mac's keychain. */
export const netlifySignIn = () => {
  try {
    const { userId, users } = JSON.parse(readFileSync(join(homedir(), 'Library/Preferences/netlify/config.json'), 'utf8'))
    const token = users[userId].auth.token
    return typeof token === 'string' && token ? token : null
  } catch {
    return null
  }
}

/** Asks Netlify, and gives its status, and its content if that could be read. Status 0 if there was no answer. Never an error: it could repeat what was sent. */
export const netlifyApi = token => async (method, path, body) => {
  try {
    const response = await fetch(API + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    })
    return { status: response.status, content: response.ok && response.status !== 204 ? await response.json().catch(() => null) : null }
  } catch {
    return { status: 0, content: null }
  }
}
export const said = status => status ? `Netlify answered ${status}` : 'Netlify could not be reached'

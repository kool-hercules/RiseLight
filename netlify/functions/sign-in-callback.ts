import type { Context } from '@netlify/functions'
import { clientIp } from './_lib/http'
import { query } from './_lib/db'
import { consumeRateLimit, isSecret, opaqueSecret } from './_lib/server'
import { refuseWrongSettings } from './_lib/settingsGuard'
import { completionHash, isProvider, provenSubject, providersFor, siteOrigin, stateHash } from './_lib/signIn'
import type { SignInProblem } from '../../types/monitor'

const back = (result: { c: string } | { e: SignInProblem }): Response => new Response(null, {
  status: 303,
  headers: {
    // After the #, so that it reaches no server and no log. The query is there
    // for Netlify: to a redirect without one it adds the query of the request,
    // which here is what the provider sent (`state` and `code`).
    location: `${siteOrigin() ?? ''}/sign-in/?back=1#${new URLSearchParams(result)}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer'
  }
})

const handle = async (request: Request, context: Context): Promise<Response> => {
  const url = new URL(request.url)
  const provider = /\/sign-in\/callback\/([^/]+)\/?$/.exec(url.pathname)?.[1]
  const state = url.searchParams.get('state')
  const code = url.searchParams.get('code')
  if (request.method !== 'GET' || !isProvider(provider) || !providersFor(request).includes(provider)) return back({ e: 'failed' })
  if (!await consumeRateLimit(`sign-in-callback:${clientIp(request, context)}`, 60)) return back({ e: 'failed' })

  // Google and Apple each have their own word for "cancelled".
  const refusal = url.searchParams.get('error')
  if (refusal) return back({ e: ['access_denied', 'user_cancelled_authorize'].includes(refusal) ? 'cancelled' : 'failed' })
  if (!isSecret(state) || !code) return back({ e: 'failed' })

  const [attempt] = await query<{ id: string }>(
    'select id from account_sign_ins where provider = $1 and state_hash = $2 and subject is null and expires_at > now()',
    [provider, stateHash(state)]
  )
  if (!attempt) return back({ e: 'expired' })

  let subject: string
  try {
    subject = await provenSubject(provider, state, code)
  } catch (error) {
    console.error(`Signing in with ${provider} failed`, error instanceof Error ? error.message : 'Unknown error')
    return back({ e: 'failed' })
  }

  // New and random, never made from the state: whoever sent somebody else a
  // sign-in link knows its state, and must not be able to finish it.
  const completion = opaqueSecret()
  const [proven] = await query<{ id: string }>(
    `update account_sign_ins set subject = $2, completion_hash = $3
      where id = $1 and subject is null and expires_at > now() returning id`,
    [attempt.id, subject, completionHash(completion)]
  )
  return back(proven ? { c: completion } : { e: 'expired' })
}

// GET /sign-in/callback/:provider   where Google or Apple sends the browser.
// It always goes on to a page of ours, never to an error in JSON.
export default async (request: Request, context: Context): Promise<Response> => {
  try {
    if (context?.deploy) refuseWrongSettings(context.deploy)
    return await handle(request, context)
  } catch (error) {
    console.error('Sign-in callback failed', error instanceof Error ? error.message : 'Unknown error')
    return back({ e: 'failed' })
  }
}

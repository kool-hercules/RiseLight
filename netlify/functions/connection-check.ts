import { endpoint, HttpError, json, only, readJson } from './_lib/http'
import { checkNursery } from './_lib/connection'

// POST /connection-check { pass }: a sleeping iPad asks, every few minutes,
// "could you still wake me?". The real answer is the `checked` message it gets
// from the service; without it, it returns to LiveKit. This is what notices
// that the family was switched off (in either list), or that our server and the service no
// longer agree, while the iPad's own connection looks fine.
//
// The signed pass from connection-ticket stands in for the device's
// credential, because checking that would keep the scale-to-zero database awake
// all night. All a pass can do is cause this message, and the service itself
// limits how often. It names the iPad, so a replaced one is told no.
export default endpoint(async request => {
  only(request, ['POST'])
  const { pass } = await readJson<{ pass?: unknown } | null>(request) ?? {}
  if (typeof pass !== 'string' || pass.length > 2048) throw new HttpError(400, 'A pass is required')
  const reached = await checkNursery(pass)
  if (reached === 'limited') throw new HttpError(429, 'Too many requests')
  if (reached === null) throw new HttpError(401, 'That pass is not valid')
  return json({ reached })
})

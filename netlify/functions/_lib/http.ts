import type { Context } from '@netlify/functions'
import { refuseWrongSettings } from './settingsGuard'

export class HttpError extends Error {
  /** `details` are sent beside the message, for clients that go by more than its text. */
  constructor(public status: number, message: string, public details: Record<string, unknown> = {}) {
    super(message)
  }
}

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  }
})

export const readJson = async <T>(request: Request): Promise<T> => {
  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) throw new HttpError(415, 'Expected JSON')
  try {
    return await request.json() as T
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

/**
 * The trailing ID of routes like /family-devices/:id. Netlify rewrites those
 * paths to the function but hands it the original URL, so the ID is read
 * from the path; ?id= is accepted too for direct function calls.
 */
export const routeId = (request: Request, route: string): string | null => {
  const url = new URL(request.url)
  const fromQuery = url.searchParams.get('id')
  if (fromQuery) return fromQuery
  const match = new RegExp(`/${route}/([^/]+)/?$`).exec(url.pathname)
  return match ? decodeURIComponent(match[1]) : null
}

export const only = (request: Request, methods: string[]): void => {
  if (!methods.includes(request.method)) throw new HttpError(405, 'Method not allowed')
}

// One IPv6 customer holds at least a /64 (2^64 addresses), so rate limits that
// counted single addresses would limit nobody.
const networkOf = (ip: string): string => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) return mapped[1]
  if (!ip.includes(':')) return ip
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::')
  const groups = head ? head.split(':') : []
  if (tail !== undefined) {
    const end = tail ? tail.split(':') : []
    groups.push(...Array(Math.max(0, 8 - groups.length - end.length)).fill('0'), ...end)
  }
  return `${groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

/** Who to count a request against: an IPv4 address, or an IPv6 /64. */
export const clientIp = (request: Request, context: Context): string => networkOf(
  context.ip || request.headers.get('x-nf-client-connection-ip') || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
)

// The native apps load from these origins and call the hosted API cross-origin.
// The web app is same-origin and needs no CORS. Extra origins (e.g. a local
// dev server) can be added with MONITOR_ALLOWED_ORIGINS, comma separated.
const NATIVE_ORIGINS = ['capacitor://localhost', 'https://localhost', 'http://localhost']

const allowedOrigin = (request: Request): string | null => {
  const origin = request.headers.get('origin')
  if (!origin) return null
  const extra = (process.env.MONITOR_ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean)
  return [...NATIVE_ORIGINS, ...extra].includes(origin) ? origin : null
}

const withCors = (request: Request, response: Response): Response => {
  const origin = allowedOrigin(request)
  if (origin) {
    response.headers.set('access-control-allow-origin', origin)
    response.headers.set('vary', 'origin')
  }
  return response
}

export const endpoint = (
  handler: (request: Request, context: Context) => Promise<Response>
) => async (request: Request, context: Context): Promise<Response> => {
  if (request.method === 'OPTIONS') {
    const preflight = new Response(null, { status: 204 })
    if (allowedOrigin(request)) {
      preflight.headers.set('access-control-allow-methods', 'GET, POST, DELETE')
      preflight.headers.set('access-control-allow-headers', 'authorization, content-type, x-pairing-device-secret, x-riselight-client, x-riselight-pass')
      preflight.headers.set('access-control-max-age', '600')
    }
    return withCors(request, preflight)
  }
  try {
    // Without Netlify's word, as in a test, db.ts still looks before it connects.
    if (context?.deploy) refuseWrongSettings(context.deploy)
    return withCors(request, await handler(request, context))
  } catch (error) {
    if (error instanceof HttpError) return withCors(request, json({ ...error.details, error: error.message }, error.status))
    console.error('Monitor API request failed', error instanceof Error ? error.message : 'Unknown error')
    return withCors(request, json({ error: 'Service unavailable' }, 503))
  }
}

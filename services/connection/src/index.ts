import {
  importPublicKey, readStatement, SOCKET_PROTOCOL, TICKET_PROTOCOL_PREFIX, type ServerCall
} from '../../../utils/connectionProtocol'
import { DEVICE_HEADER, ISSUED_HEADER, type NurseryConnection } from './nurseryConnection'

export { NurseryConnection } from './nurseryConnection'

export interface Env {
  NURSERIES: DurableObjectNamespace<NurseryConnection>
  /** Set with `wrangler secret put`, so deploying never overwrites it. */
  CONNECTION_PUBLIC_KEY?: string
}

const ROUTE = /^\/v1\/nurseries\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\/(socket|wake|check|access-changed))?$/

const answer = (status: number, body: unknown = {}): Response =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

const connect = async (request: Request, env: Env, key: CryptoKey, nursery: string): Promise<Response> => {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return answer(426)
  const offered = (request.headers.get('sec-websocket-protocol') ?? '').split(',').map(item => item.trim())
  const text = offered.find(item => item.startsWith(TICKET_PROTOCOL_PREFIX))
  if (!text || !offered.includes(SOCKET_PROTOCOL)) return answer(401)
  const ticket = await readStatement(key, text.slice(TICKET_PROTOCOL_PREFIX.length), 'device')
  if (!ticket || ticket.kind !== 'nursery') return answer(401)
  if (ticket.nursery !== nursery) return answer(403)
  // The object names every sender from the ticket, never from what it says.
  return env.NURSERIES.get(env.NURSERIES.idFromName(nursery)).fetch(new Request(request.url, {
    headers: { upgrade: 'websocket', [DEVICE_HEADER]: ticket.device, [ISSUED_HEADER]: String(ticket.at) }
  }))
}

const serverCall = async (request: Request, key: CryptoKey, path: string): Promise<ServerCall | null> => {
  const [, text] = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '') ?? []
  const call = text ? await readStatement(key, text, 'server') : null
  return call?.method === request.method && call.path === path ? call : null
}

export default {
  // Everything is checked here, so a stranger's request never reaches, or
  // creates, an object.
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url)
    const [, nursery, action] = ROUTE.exec(pathname) ?? []
    if (!nursery) return answer(404)
    if (request.method !== (action && action !== 'socket' ? 'POST' : 'GET')) return answer(405)
    if (!env.CONNECTION_PUBLIC_KEY) return answer(503)
    const key = await importPublicKey(env.CONNECTION_PUBLIC_KEY)
    if (action === 'socket') return connect(request, env, key, nursery)

    const call = await serverCall(request, key, pathname)
    if (!call) return answer(401)
    const connection = env.NURSERIES.get(env.NURSERIES.idFromName(nursery))
    switch (action) {
      case 'wake': return answer(200, await connection.wake())
      case 'check': return answer(200, await connection.check())
      case 'access-changed': return answer(200, await connection.accessChanged(call.at))
      default: return answer(200, await connection.status())
    }
  }
} satisfies ExportedHandler<Env>

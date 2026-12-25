import {
  readStatement, SOCKET_PROTOCOL, TICKET_PROTOCOL_PREFIX, type ServerCall
} from '../../../utils/connectionProtocol'
import { publicKeys, type Env } from './keys'
import { TICKET_HEADER } from './nurseryConnection'

export { NurseryConnection } from './nurseryConnection'

const ROUTE = /^\/v1\/nurseries\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\/(socket|wake|check|access-changed|access))?$/

const answer = (status: number, body: unknown = {}): Response =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

const connect = async (request: Request, env: Env, keys: CryptoKey[], nursery: string): Promise<Response> => {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return answer(426)
  const offered = (request.headers.get('sec-websocket-protocol') ?? '').split(',').map(item => item.trim())
  const text = offered.find(item => item.startsWith(TICKET_PROTOCOL_PREFIX))
  if (!text || !offered.includes(SOCKET_PROTOCOL)) return answer(401)
  const ticket = await readStatement(keys, text.slice(TICKET_PROTOCOL_PREFIX.length), 'device')
  if (!ticket || !['nursery', 'member'].includes(ticket.kind)) return answer(401)
  if (ticket.nursery !== nursery) return answer(403)
  // The object names every sender from the ticket, never from what it says.
  return env.NURSERIES.get(env.NURSERIES.idFromName(nursery)).fetch(new Request(request.url, {
    headers: { upgrade: 'websocket', [TICKET_HEADER]: JSON.stringify(ticket) }
  }))
}

const serverCall = async (request: Request, keys: CryptoKey[], path: string): Promise<ServerCall | null> => {
  const [, text] = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '') ?? []
  const call = text ? await readStatement(keys, text, 'server') : null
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
    const keys = await publicKeys(env)
    if (!keys.length) return answer(503)
    if (action === 'socket') return connect(request, env, keys, nursery)

    const call = await serverCall(request, keys, pathname)
    if (!call) return answer(401)
    const connection = env.NURSERIES.get(env.NURSERIES.idFromName(nursery))
    switch (action) {
      case 'wake': return answer(200, await connection.wake())
      case 'check': {
        if (!call.device) return answer(400)
        const status = await connection.check(call.device)
        return answer(status ? 200 : 429, status ?? {})
      }
      case 'access-changed': return answer(200, await connection.accessChanged(call.at))
      case 'access':
        if (!Array.isArray(call.devices)) return answer(400)
        return answer(200, await connection.access(call.at, call.devices))
      default: return answer(200, await connection.status())
    }
  }
} satisfies ExportedHandler<Env>

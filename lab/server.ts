// The pages and functions for lab/together.mjs, on a database of its own.
// Never for production.
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import pg from 'pg'
import connectionCheck from '../netlify/functions/connection-check'
import connectionTicket from '../netlify/functions/connection-ticket'
import directAccess from '../netlify/functions/direct-access'
import directGrant from '../netlify/functions/direct-grant'
import familyDevices from '../netlify/functions/family-devices'
import familyInvites from '../netlify/functions/family-invites'
import mediaToken from '../netlify/functions/media-token'
import nurseries from '../netlify/functions/nurseries'
import roomControl from '../netlify/functions/room-control'
import { useQueryForTests } from '../netlify/functions/_lib/db'
import { credentialHash } from '../netlify/functions/_lib/server'
import { migrate } from '../scripts/lib/migrations.mjs'

type Handler = (request: Request, context: never) => Promise<Response>
const handlers = {
  'connection-check': connectionCheck, 'connection-ticket': connectionTicket, 'direct-access': directAccess, 'direct-grant': directGrant,
  'family-devices': familyDevices, 'family-invites': familyInvites, 'media-token': mediaToken, nurseries, 'room-control': roomControl
} as unknown as Record<string, Handler>

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
export const setUp = async (): Promise<void> => {
  const admin = await pool.connect()
  await migrate(admin)
  admin.release()
  const run = async (client: pg.Pool | pg.PoolClient, text: string, values?: unknown[]) => (await client.query(text, values)).rows
  useQueryForTests(((text: string, values?: unknown[]) => run(pool, text, values)) as never, (async (statements: [string, unknown[]?][]) => {
    const client = await pool.connect()
    try {
      await client.query('begin')
      const results = []
      for (const [text, values] of statements) results.push(await run(client, text, values))
      await client.query('commit')
      return results
    } finally {
      client.release()
    }
  }) as never)
}

/** Two rooms, each with its iPad, and the phones of their family. */
export const family = async (rooms: string[], phones: string[]) => {
  const one = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows[0]
  const household = (await one('insert into households default values returning id')).id as string
  const add = async (monitor: string, member: string | null, name: string, role = 'monitor') => {
    const secret = randomBytes(32).toString('base64url')
    const { id } = await one(`insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash) values ($1,$2,$3,$4,$5,$6) returning id`,
      [household, monitor, member, name, member ? 'member' : 'nursery', credentialHash(secret)])
    return { deviceId: id as string, secret, role, monitorId: monitor, householdId: household, displayName: name }
  }
  const made = []
  for (const name of rooms) {
    const { id, room_name } = await one('insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), $2) returning id, room_name', [household, name])
    made.push({ id: id as string, name, room: room_name as string, pad: await add(id, null, `${name} iPad`) })
  }
  const devices = []
  for (const name of phones) {
    const { id } = await one(`insert into members (household_id, display_name, access_role) values ($1, $2, $3) returning id`, [household, name, devices.length ? 'caregiver' : 'owner'])
    devices.push(await add(made[0]!.id, id, name, devices.length ? 'viewer' : 'owner'))
  }
  return { household, rooms: made, phones: devices }
}

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' }
export const serve = (port: number, root: string): Promise<void> => new Promise(done => {
  createServer((request, answer) => {
    void (async () => {
      const url = new URL(request.url!, `http://127.0.0.1:${port}`)
      const handler = handlers[url.pathname.split('/')[1]!]
      if (handler) {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(chunk as Buffer)
        const response = await handler(
          new Request(url, { method: request.method, headers: request.headers as never, ...(chunks.length && { body: Buffer.concat(chunks) }) }),
          { ip: '127.0.0.1', waitUntil: () => undefined } as never
        )
        answer.writeHead(response.status, { 'content-type': 'application/json' }).end(await response.text())
        return
      }
      for (const file of [url.pathname, `${url.pathname}/index.html`]) {
        const body = await readFile(join(root, file)).catch(() => null)
        if (body) return void answer.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body)
      }
      answer.writeHead(404).end()
    })().catch(() => answer.writeHead(500).end())
  }).listen(port, '127.0.0.1', done)
})

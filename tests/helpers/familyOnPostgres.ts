import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { vi } from 'vitest'
import { useQueryForTests } from '../../netlify/functions/_lib/db'
import { credentialHash } from '../../netlify/functions/_lib/server'
import { migrate } from '../../scripts/lib/migrations.mjs'
import { randomSecret } from '../../utils/monitorSecurity'

export interface Device { deviceId: string; secret: string; memberId: string | null }
export interface Room { id: string; camera: Device }

/** A schema of its own in the test database, which the functions then use. `visits` counts how often they ask it. */
export const familyOnPostgres = async (url: string) => {
  const schema = `keys_test_${randomUUID().replace(/-/g, '')}`
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  await admin.query(`create schema ${schema}`)
  await admin.query(`set search_path to ${schema}`)
  await migrate(admin)
  await admin.end()
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 8 })
  const visits = vi.fn()
  useQueryForTests(async (text, params) => { visits(text); return (await pool.query(text, params)).rows }, async statements => {
    visits(statements.map(([text]) => text).join(';'))
    const client = await pool.connect()
    try {
      await client.query('begin')
      const rows = []
      for (const [text, params] of statements) rows.push((await client.query(text, params)).rows)
      await client.query('commit')
      return rows
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
  })
  const sql = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows

  const addDevice = async (householdId: string, monitorId: string, memberId: string | null): Promise<Device> => {
    const secret = randomSecret()
    const [{ id }] = await sql(
      `insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
       values ($1, $2, $3, 'Device', $4, $5) returning id`, [householdId, monitorId, memberId, memberId ? 'member' : 'nursery', credentialHash(secret)])
    return { deviceId: id, secret, memberId }
  }
  return {
    pool,
    sql,
    visits,
    addDevice,
    async addFamily(...names: string[]) {
      const [{ id: householdId }] = await sql('insert into households default values returning id')
      const rooms: Room[] = []
      for (const [index, name] of names.entries()) {
        const [{ id }] = await sql(
          'insert into monitors (household_id, room_name, display_name, sort_order) values ($1, new_monitor_room_name(), $2, $3) returning id', [householdId, name, index])
        rooms.push({ id, camera: await addDevice(householdId, id, null) })
      }
      return { householdId, rooms }
    },
    async addMember({ householdId, rooms }: { householdId: string; rooms: Room[] }, role: string, endsAt: string | null = null): Promise<Device> {
      const [{ id }] = await sql(
        'insert into members (household_id, display_name, access_role, access_expires_at) values ($1, $2, $2::text::member_role, $3) returning id', [householdId, role, endsAt])
      return addDevice(householdId, rooms[0].id, id)
    },
    async close() {
      useQueryForTests(null)
      await pool.query(`drop schema ${schema} cascade`)
      await pool.end()
    }
  }
}

type Handler = (request: Request, context: never) => Promise<Response>
export const ask = async (
  handler: Handler, path: string, { as, body, method = body === undefined ? 'GET' : 'POST', headers = {} }:
    { as?: Pick<Device, 'deviceId' | 'secret'>; body?: unknown; method?: string; headers?: Record<string, string> } = {}
) => {
  const response = await handler(new Request(`https://riselight.test${path}`, {
    method,
    headers: {
      'content-type': 'application/json', 'x-riselight-client': 'riselight-web; api=2', ...headers,
      ...(as && { authorization: `Device ${as.deviceId}.${as.secret}` })
    },
    ...(body !== undefined && { body: JSON.stringify(body) })
  }), { ip: '10.0.0.1', waitUntil: () => undefined } as never)
  return { status: response.status, body: await response.json() as any }
}

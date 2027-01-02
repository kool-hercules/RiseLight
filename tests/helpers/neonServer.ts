import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { neonConfig } from '@neondatabase/serverless'
import pg from 'pg'

// Speaks Neon's SQL over HTTP in front of a plain Postgres, so that the functions'
// own connection is tested, with the database their DATABASE_URL names.

const asText = { getTypeParser: () => (value: unknown) => value }

interface Asked { query: string; params: unknown[] }

/** `asked`: the name of the database of every request, in order. */
export const openNeon = async (): Promise<{ asked: string[]; close: () => Promise<void> }> => {
  const asked: string[] = []
  const pools = new Map<string, pg.Pool>()
  const poolOf = (address: string): pg.Pool => {
    const pool = pools.get(address) ?? new pg.Pool({ connectionString: address, max: 4 })
    pools.set(address, pool)
    return pool
  }
  const server: Server = createServer((request, answer) => {
    void (async () => {
      const address = String(request.headers['neon-connection-string'])
      asked.push(new URL(address).pathname.slice(1))
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Asked | { queries: Asked[] }
      const client = await poolOf(address).connect()
      const run = async ({ query, params }: Asked) => {
        const { fields, rows, rowCount, command } = await client.query({ text: query, values: params, rowMode: 'array', types: asText as never })
        return { fields: fields.map(({ name, dataTypeID }) => ({ name, dataTypeID })), rows, rowCount, command }
      }
      try {
        if (!('queries' in body)) return void answer.end(JSON.stringify(await run(body)))
        await client.query('begin')
        const results = []
        for (const each of body.queries) results.push(await run(each))
        await client.query('commit')
        answer.end(JSON.stringify({ results }))
      } catch (error) {
        await client.query('rollback')
        answer.writeHead(400).end(JSON.stringify({ message: (error as Error).message, code: (error as { code?: string }).code }))
      } finally {
        client.release()
      }
    })().catch(() => answer.writeHead(500).end('{}'))
  })
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', done) })
  const before = neonConfig.fetchEndpoint
  neonConfig.fetchEndpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sql`
  return {
    asked,
    close: async () => {
      neonConfig.fetchEndpoint = before
      server.closeAllConnections()
      server.close()
      await Promise.all([...pools.values()].map(pool => pool.end()))
    }
  }
}

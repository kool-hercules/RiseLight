// One nursery per test, its iPad, its phones and our server, talking to the
// service in the real Workers runtime (workerd).
import { env, exports } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import {
  GRANT_LIFETIME_MS, importSigningKey, signStatement, SOCKET_PROTOCOL, TICKET_LIFETIME_MS,
  type Grant, type NurseryStatus, type NurseryTicket, type PhoneServiceMessage, type PhoneTicket, type ServiceMessage
} from '../../../utils/connectionProtocol'
import type { Env } from '../src/keys'

const { NURSERIES, TEST_SIGNING_KEY, TEST_NEWER_SIGNING_KEY } = env as unknown as Env & { TEST_SIGNING_KEY: string; TEST_NEWER_SIGNING_KEY: string }
const worker = (exports as unknown as { default: Fetcher }).default
const key = await importSigningKey(TEST_SIGNING_KEY)
const newerKey = await importSigningKey(TEST_NEWER_SIGNING_KEY)
const origin = 'https://connection.test'

let nursery: string
let device: string
let lastTicket = 0

const objectOf = (id = nursery) => NURSERIES.get(NURSERIES.idFromName(id))

// Never two in the same millisecond: real ones are a round trip apart.
const next = () => lastTicket = Math.max(Date.now(), lastTicket + 1)
const ticket = (changes: Partial<NurseryTicket> = {}, signer = key) =>
  signStatement(signer, { aud: 'device', kind: 'nursery', nursery, device, at: next(), exp: Date.now() + TICKET_LIFETIME_MS, ...changes })
const phoneTicket = (phone: string, changes: Partial<PhoneTicket> = {}) => signStatement(key, {
  aud: 'device', kind: 'member', nursery, device: phone, purpose: 'video', at: next(), exp: Date.now() + TICKET_LIFETIME_MS, ...changes
})
const grant = (phone: string, changes: Partial<Grant> = {}, signer = key) => signStatement(signer, {
  aud: 'stream', kind: 'member', nursery, device: phone, fingerprint: 'AB', at: next(), exp: Date.now() + GRANT_LIFETIME_MS, ...changes
})

const open = (text: string, id = nursery, protocols = `${SOCKET_PROTOCOL}, ticket.${text}`) =>
  worker.fetch(`${origin}/v1/nurseries/${id}/socket`, { headers: { upgrade: 'websocket', 'sec-websocket-protocol': protocols } })

const connect = async <Message = ServiceMessage>(text?: string, id = nursery) => {
  const response = await open(text ?? await ticket(), id)
  expect(response.status).toBe(101)
  const socket = response.webSocket!
  const received: (Message | 'pong')[] = []
  const closed: number[] = []
  socket.accept()
  socket.addEventListener('message', ({ data }) => { received.push(data === 'pong' ? 'pong' : JSON.parse(data as string)) })
  socket.addEventListener('close', ({ code }) => { closed.push(code) })
  return {
    received, closed, protocol: response.headers.get('sec-websocket-protocol'),
    send: (message: unknown) => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
    close: () => socket.close(1000),
    /** The next message, taken off the list. */
    next: () => vi.waitFor(() => {
      expect(received.length).toBeGreaterThan(0)
      return received.shift()!
    })
  }
}

const connected = async () => {
  const pad = await connect()
  expect(await pad.next()).toEqual({ type: 'welcome' })
  return pad
}

/** A phone that has heard its welcome. */
const phoneConnected = async (id: string = crypto.randomUUID(), changes: Partial<PhoneTicket> = {}) => {
  const phone = await connect<PhoneServiceMessage>(await phoneTicket(id, changes))
  expect(await phone.next()).toEqual({ type: 'welcome' })
  expect(await phone.next()).toMatchObject({ type: 'presence' })
  return { ...phone, id }
}

const server = async (action = '', { method = action ? 'POST' : 'GET', signedPath, signedMethod = method, id = nursery, at = Date.now(), exp = Date.now() + 60_000, signer = key, asking = device, devices } = {} as {
  method?: string; signedPath?: string; signedMethod?: string; id?: string; at?: number; exp?: number; signer?: CryptoKey
  /** The iPad a check is for, and who has access. */
  asking?: string; devices?: string[]
}) => {
  const path = `/v1/nurseries/${id}${action && `/${action}`}`
  const statement = await signStatement(signer, { aud: 'server', method: signedMethod, path: signedPath ?? path, at, exp, ...(action === 'check' && { device: asking }), ...(devices && { devices }) })
  return worker.fetch(origin + path, { method, headers: { authorization: `Bearer ${statement}` } })
}
const status = async () => await (await server()).json() as NurseryStatus
const wake = async () => {
  const response = await server('wake')
  expect(response.status).toBe(200)
  return await response.json() as NurseryStatus
}
const wakeIdOf = (message: ServiceMessage | 'pong'): string => {
  expect(message).toMatchObject({ type: 'wake', wakeId: expect.any(String) })
  return (message as { wakeId: string }).wakeId
}
const settle = () => new Promise(resolve => { setTimeout(resolve, 50) })
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  nursery = crypto.randomUUID()
  device = crypto.randomUUID()
  lastTicket = 0
})
afterEach(() => { vi.useRealTimers() })

export { NURSERIES, worker, key, newerKey, origin, nursery, device, objectOf, ticket, phoneTicket, grant, open, connect, connected, phoneConnected, server, status, wake, wakeIdOf, settle, later }

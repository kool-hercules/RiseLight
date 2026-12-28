// Phones on the service: who they are, what they may say, and that an answer
// only ever reaches the phone that asked.
import { evictDurableObject, runDurableObjectAlarm } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { CLOCK_DIFFERENCE_MS, CLOSE, REFUSALS, type Grant, type PhoneServiceMessage } from '../../../utils/connectionProtocol'
import { MESSAGES_PER_MINUTE, PHONE_SOCKETS, SESSIONS_PER_PHONE, WAKE_REPEAT_FOR_MS, WAKE_REPEAT_MS } from '../src/nurseryConnection'
import {
  connect, connected, device, grant, later, newerKey, objectOf, open, phoneConnected, phoneTicket, server, settle, status, ticket, wake, wakeIdOf
} from './helpers'

type Phone = Awaited<ReturnType<typeof phoneConnected>>

const session = () => crypto.randomUUID()
const offer = async (phone: Phone, id: string, changes: Partial<Grant> = {}) => {
  const message = { type: 'offer', session: id, sdp: `offer of ${phone.id}`, grant: await grant(phone.id, changes) }
  phone.send(message)
  return message
}
/** An iPad that heard its welcome, and phones that heard it arrive. */
const family = async (phones = 1) => {
  const pad = await connected()
  return [pad, ...await Promise.all(Array.from({ length: phones }, () => phoneConnected()))] as [Awaited<ReturnType<typeof connected>>, ...Phone[]]
}

describe('phones connecting', () => {
  it('are told whether the iPad is there and can stream, at once and at each change', async () => {
    const early = await connect<PhoneServiceMessage>(await phoneTicket(session()))
    expect(await early.next()).toEqual({ type: 'welcome' })
    expect(await early.next()).toEqual({ type: 'presence', nursery: false, direct: false })
    const pad = await connected()
    expect(await early.next()).toEqual({ type: 'presence', nursery: true, direct: false })
    pad.send({ type: 'direct', ready: true })
    expect(await early.next()).toEqual({ type: 'presence', nursery: true, direct: true })
    pad.send({ type: 'direct', ready: true })
    const late = await connect<PhoneServiceMessage>(await phoneTicket(session()))
    await late.next()
    expect(await late.next()).toEqual({ type: 'presence', nursery: true, direct: true })
    pad.send({ type: 'direct', ready: false })
    expect(await early.next()).toEqual({ type: 'presence', nursery: true, direct: false })
    pad.close()
    expect(await early.next()).toEqual({ type: 'presence', nursery: false, direct: false })
  })

  it('never make the nursery look connected, and hear nothing meant for the iPad', async () => {
    const phone = await phoneConnected()
    phone.send({ type: 'sleep' })
    phone.send({ type: 'direct', ready: true })
    expect(await wake()).toEqual({ connectedDevice: null, asleep: false })
    expect(await phone.next()).toEqual({ type: 'nursery-unreachable' })
    await server('check')
    await settle()
    expect(phone.received).toEqual([])
    expect(await status()).toEqual({ connectedDevice: null, asleep: false })
  })

  it('replace only their own older connection of the same purpose', async () => {
    const [pad, phone, other] = await family(2)
    const audio = await phoneConnected(phone.id, { purpose: 'audio' })
    const again = await phoneConnected(phone.id)
    await vi.waitFor(() => expect(phone.closed).toEqual([CLOSE.replaced]))
    expect([pad, other, audio, again].map(({ closed }) => closed)).toEqual([[], [], [], []])
  })

  it('may arrive in any order, but no ticket works twice', async () => {
    const [first, second] = [session(), session()]
    const older = await phoneTicket(first)
    const newer = await phoneTicket(second)
    await connect(newer)
    await connect(older)
    expect((await open(older)).status).toBe(401)
    expect((await open(newer)).status).toBe(401)
  })

  it('are limited in number, without shutting out one that reconnects', async () => {
    const phones = await Promise.all(Array.from({ length: PHONE_SOCKETS }, () => phoneConnected()))
    expect((await open(await phoneTicket(session()))).status).toBe(503)
    await phoneConnected(phones[0].id)
    await connected()
  })

  it("end with a sitter's access, not twelve hours later", async () => {
    const until = Date.now() + 60_000
    const [pad] = await family(0)
    const sitter = await phoneConnected(session(), { until })
    const id = session()
    await offer(sitter, id, { exp: until })
    await pad.next()
    later(61_000)
    // Even before the timer runs, nothing passes in either direction.
    pad.send({ type: 'answer', session: id, sdp: 'late', grant: 'late' })
    await vi.waitFor(() => expect(sitter.closed).toEqual([CLOSE.accessChanged]))
    expect(sitter.received).toEqual([])
    expect((await open(await phoneTicket(sitter.id, { until }))).status).toBe(401)
  })

  it("are closed by the timer when a sitter's access ends", async () => {
    const sitter = await phoneConnected(session(), { until: Date.now() + 60_000 })
    later(60_000)
    expect(await runDurableObjectAlarm(objectOf())).toBe(true)
    await vi.waitFor(() => expect(sitter.closed).toEqual([CLOSE.accessChanged]))
  })
})

describe('setting up a direct stream', () => {
  it('passes offer, answer and goodbye between one phone and the iPad, across a restart', async () => {
    const [pad, phone, other] = await family(2)
    const id = session()
    const sent = await offer(phone, id, { session: id })
    expect(await pad.next()).toEqual({ ...sent, from: phone.id })
    await evictDurableObject(objectOf())
    pad.send({ type: 'answer', session: id, sdp: 'answer', grant: 'the iPad\'s', from: 'nobody', extra: 1 })
    expect(await phone.next()).toEqual({ type: 'answer', session: id, sdp: 'answer', grant: 'the iPad\'s' })
    phone.send({ type: 'bye', session: id, from: other.id })
    expect(await pad.next()).toEqual({ type: 'bye', from: phone.id, session: id })
    pad.send({ type: 'answer', session: id, sdp: 'late', grant: 'late' })
    await settle()
    expect([phone.received, other.received]).toEqual([[], []])
  })

  it('names the sender from its ticket, whatever the message says', async () => {
    const [pad, phone, other] = await family(2)
    const id = session()
    phone.send({ type: 'offer', session: id, sdp: 'x', grant: await grant(phone.id), from: other.id })
    expect(await pad.next()).toMatchObject({ type: 'offer', from: phone.id })
  })

  it('keeps two phones apart', async () => {
    const [pad, one, two] = await family(2)
    const [first, second] = [session(), session()]
    await offer(one, first)
    await pad.next()
    await offer(two, second)
    await pad.next()
    for (const reason of REFUSALS) {
      pad.send({ type: 'refused', session: second, reason })
      expect(await two.next()).toEqual({ type: 'refused', session: second, reason })
    }
    pad.send({ type: 'refused', session: second, reason: 'because' })
    pad.send({ type: 'bye', session: first })
    expect(await one.next()).toEqual({ type: 'bye', session: first })
    await settle()
    expect([one.received, two.received]).toEqual([[], []])
  })

  it("does not let one phone take over or end another's session", async () => {
    const [pad, one, two] = await family(2)
    const id = session()
    await offer(one, id)
    await pad.next()
    await offer(two, id)
    expect(await two.next()).toEqual({ type: 'refused', session: id, reason: 'grant' })
    two.send({ type: 'bye', session: id })
    pad.send({ type: 'answer', session: id, sdp: 'answer', grant: 'g' })
    expect(await one.next()).toMatchObject({ type: 'answer', session: id })
    await settle()
    expect([pad.received, two.received]).toEqual([[], []])
  })

  it('answers the newest connection of a phone that offered again', async () => {
    const [pad, phone] = await family()
    const id = session()
    await offer(phone, id)
    await pad.next()
    const again = await phoneConnected(phone.id)
    await offer(again, id)
    await pad.next()
    pad.send({ type: 'answer', session: id, sdp: 'answer', grant: 'g' })
    expect(await again.next()).toMatchObject({ type: 'answer', session: id })
  })

  it('remembers so many sessions for each phone', async () => {
    const [pad, phone] = await family()
    const ids = Array.from({ length: SESSIONS_PER_PHONE + 1 }, session)
    for (const id of ids) {
      await offer(phone, id)
      await pad.next()
    }
    for (const id of ids) pad.send({ type: 'bye', session: id })
    await vi.waitFor(() => expect(phone.received.map(message => (message as { session: string }).session)).toEqual(ids.slice(1)))
  })

  it('passes on no offer whose grant does not hold', async () => {
    const [pad, phone, other] = await family(2)
    const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
    const id = session()
    const good = await grant(phone.id)
    const wrong = {
      forged: await grant(phone.id, {}, stranger.privateKey),
      altered: `${good.slice(0, 20)}x${good.slice(21)}`,
      'a ticket': await phoneTicket(phone.id),
      "another phone's": await grant(other.id),
      "another nursery's": await grant(phone.id, { nursery: session() }),
      "another session's": await grant(phone.id, { session: session() }),
      "an iPad's": await grant(phone.id, { kind: 'nursery' }),
      expired: await grant(phone.id, { exp: Date.now() - 1 }),
      'from the future': await grant(phone.id, { at: Date.now() + CLOCK_DIFFERENCE_MS + 5000 }),
      nonsense: 'x'
    }
    for (const [what, text] of Object.entries(wrong)) {
      phone.send({ type: 'offer', session: id, sdp: 'x', grant: text })
      expect(await phone.next(), what).toEqual({ type: 'refused', session: id, reason: 'grant' })
    }
    await settle()
    expect(pad.received).toEqual([])
    phone.send({ type: 'offer', session: id, sdp: 'x', grant: good })
    expect(await pad.next()).toMatchObject({ type: 'offer', session: id })
  })

  it('takes a grant signed with either key while they are being changed', async () => {
    const [pad, phone] = await family()
    for (const text of [await grant(phone.id), await grant(phone.id, {}, newerKey)]) {
      phone.send({ type: 'offer', session: session(), sdp: 'x', grant: text })
      expect(await pad.next()).toMatchObject({ type: 'offer', grant: text })
    }
  })

  describe('while a signature is being checked', () => {
    /** Sends an offer, and lets something happen before the service knows whether its grant is signed. */
    const during = async (phone: Phone, text: string, happens: () => unknown) => {
      const verify = crypto.subtle.verify.bind(crypto.subtle)
      let finish = () => {}
      const held = new Promise<void>(resolve => { finish = resolve })
      const spy = vi.spyOn(crypto.subtle, 'verify').mockImplementation(async (...args) => {
        const signed = new TextDecoder().decode(args[3] as Uint8Array)
        if (text.startsWith(signed)) await held
        return verify(...args)
      })
      try {
        phone.send({ type: 'offer', session: session(), sdp: 'x', grant: text })
        await vi.waitFor(() => expect(spy).toHaveBeenCalled())
        await happens()
        finish()
        await settle()
      } finally {
        spy.mockRestore()
      }
    }

    it('an access change still counts', async () => {
      const pad = await connected()
      const id = session()
      const text = await grant(id)
      later(1000)
      const changedAt = Date.now()
      later(1000)
      // Connected after the change, of which word arrives late, with a grant from before it.
      const newPad = await connected()
      const phone = await phoneConnected(id)
      await during(phone, text, () => server('access-changed', { at: changedAt }))
      expect([pad.received, newPad.received]).toEqual([[], []])
      expect(phone.received).toEqual([expect.objectContaining({ type: 'refused', reason: 'grant' })])
    })

    it('a phone that is gone offers nothing', async () => {
      const [pad, phone] = await family()
      await during(phone, await grant(phone.id), () => phoneConnected(phone.id))
      expect(phone.closed).toEqual([CLOSE.replaced])
      expect(pad.received).toEqual([])
    })
  })

  it('ignores what a phone or an iPad may not say, and messages with parts missing', async () => {
    const [pad, phone, other] = await family(2)
    const id = session()
    await offer(phone, id)
    await pad.next()
    const text = await grant(phone.id)
    for (const message of [
      { type: 'answer', session: id, sdp: 'x', grant: 'x' }, { type: 'refused', session: id, reason: 'full' }, { type: 'awake' },
      { type: 'offer', session: 'not-a-uuid', sdp: 'x', grant: text }, { type: 'offer', session: id, grant: text },
      { type: 'offer', session: id, sdp: 'x' }, { type: 'offer', session: [id], sdp: {}, grant: text }, { type: 'bye' }, { type: 'bye', session: session() }
    ]) phone.send(message)
    for (const message of [
      { type: 'offer', session: id, sdp: 'x', grant: text }, { type: 'need-livekit' },
      { type: 'answer', session: id, sdp: 'x' }, { type: 'answer', session: session(), sdp: 'x', grant: 'x' }, { type: 'refused', session: id }
    ]) pad.send(message)
    await settle()
    expect([pad.received, phone.received, other.received]).toEqual([[], [], []])
    expect([pad.closed, phone.closed]).toEqual([[], []])
  })
})

describe('losing access', () => {
  it('closes phones too, and refuses a grant from before the change on a new connection', async () => {
    const [pad, phone] = await family()
    const before = await grant(phone.id)
    later(1000)
    await server('access-changed')
    await vi.waitFor(() => expect([pad.closed, phone.closed]).toEqual([[CLOSE.accessChanged], [CLOSE.accessChanged]]))
    later(1000)
    const [newPad, again] = [await connected(), await phoneConnected(phone.id)]
    const id = session()
    again.send({ type: 'offer', session: id, sdp: 'x', grant: before })
    expect(await again.next()).toEqual({ type: 'refused', session: id, reason: 'grant' })
    await offer(again, id)
    expect(await newPad.next()).toMatchObject({ type: 'offer', session: id })
  })

  it('wins over an offer that arrived at the same moment', { timeout: 30_000 }, async () => {
    // Each signature takes a different time to check, so the two overlap in every way.
    const verify = crypto.subtle.verify.bind(crypto.subtle)
    const slowly = vi.spyOn(crypto.subtle, 'verify').mockImplementation(async (...args) => {
      await new Promise(resolve => { setTimeout(resolve, Math.random() * 6) })
      return verify(...args)
    })
    // A nursery for each round, held here: one that runs out of time can't reach the next test's.
    const round = async (): Promise<number> => {
      const [id, iPad, member] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
      const at = Date.now()
      // The change leaves the iPad connected, so only the phone's side can stop the offer.
      const pad = await connect(await ticket({ nursery: id, device: iPad, at: at + 1000 }), id)
      await pad.next()
      const phone = await connect(await phoneTicket(member, { nursery: id, at: at - 2 }), id)
      await phone.next()
      const text = await grant(member, { nursery: id, at: at - 1 })
      const changing = server('access-changed', { id, at })
      phone.send({ type: 'offer', session: crypto.randomUUID(), sdp: 'x', grant: text })
      expect((await changing).status).toBe(200)
      // Whatever got through did so before the change was confirmed.
      const passed = pad.received.length
      await settle()
      expect(pad.received.length).toBe(passed)
      expect(pad.closed).toEqual([])
      await vi.waitFor(() => expect(phone.closed).toEqual([CLOSE.accessChanged]))
      return passed
    }
    try {
      const passed: number[] = []
      for (let done = 0; done < 5; done++) passed.push(...await Promise.all(Array.from({ length: 10 }, round)))
      // Otherwise this proved nothing.
      expect(passed).toContain(0)
    } finally {
      slowly.mockRestore()
    }
  })
})

describe('needing LiveKit', () => {
  it('wakes the iPad, and tells phones once it is there', async () => {
    const [pad, phone, other] = await family(2)
    pad.send({ type: 'sleep' })
    await pad.next()
    phone.send({ type: 'need-livekit' })
    const wakeId = wakeIdOf(await pad.next())
    pad.send({ type: 'awake', wakeId })
    expect(await phone.next()).toEqual({ type: 'nursery-awake' })
    expect(await other.next()).toEqual({ type: 'nursery-awake' })
    expect(await status()).toEqual({ connectedDevice: device, asleep: false })
  })

  it('says after a minute that the iPad does not answer, once', async () => {
    const [pad, phone] = await family()
    phone.send({ type: 'need-livekit' })
    await pad.next()
    const pass = async (time: number) => {
      for (let passed = 0; passed < time; passed += WAKE_REPEAT_MS) {
        later(WAKE_REPEAT_MS)
        await runDurableObjectAlarm(objectOf())
      }
      await settle()
    }
    await pass(WAKE_REPEAT_FOR_MS - WAKE_REPEAT_MS)
    expect(phone.received).toEqual([])
    await pass(WAKE_REPEAT_FOR_MS)
    expect(phone.received).toEqual([{ type: 'nursery-unreachable' }])
  })

  it('says so at once when no iPad is connected, and wakes the next one that is', async () => {
    const phone = await phoneConnected()
    phone.send({ type: 'need-livekit' })
    expect(await phone.next()).toEqual({ type: 'nursery-unreachable' })
    expect(await (await connect()).next()).toEqual({ type: 'welcome', wakeId: expect.any(String) })
  })
})

describe('how much each may say', () => {
  it('is less for a phone than for the iPad that answers them all', async () => {
    const [pad, phone] = await family()
    for (let index = 0; index <= MESSAGES_PER_MINUTE.member; index++) for (const end of [pad, phone]) end.send({ type: 'unknown' })
    await vi.waitFor(() => expect(phone.closed).toEqual([CLOSE.tooManyMessages]))
    expect(pad.closed).toEqual([])
  })
})

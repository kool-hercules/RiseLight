import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { connect } from 'node:http2'
import type { Notice } from '../../../utils/roomNotice/noticeLimits'

// Sends an iPhone a notification of sound or movement in a room, through Apple's
// push service. Off unless both variables below are set, which
// scripts/send-apple-push-key.mjs does (CAPACITOR.md).

const APPLE = 'https://api.push.apple.com'
/** Both are public: they are in the site's apple-app-site-association too. */
const TEAM_ID = '476L6PFM8R'
const APP_ID = 'com.riselight.app'
/** A phone that is out of reach for longer isn't told any more: it would be old news. */
const KEEP_FOR_S = 5 * 60
const ANSWER_LIMIT_MS = 10_000
/** Apple wants a new token at most every 20 minutes, and none older than an hour. */
const TOKEN_EVERY_S = 30 * 60

export interface PushKey { key: KeyObject; id: string }

/** The key, if it is set up. Never says what is wrong with it: that could repeat it. */
export const pushKey = (): PushKey | null => {
  const { APPLE_PUSH_KEY: pasted, APPLE_PUSH_KEY_ID: id } = process.env
  if (!pasted || !id) return null
  try {
    const body = pasted.replace(/\\n/g, '').replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')
    const key = createPrivateKey({ key: Buffer.from(body, 'base64'), format: 'der', type: 'pkcs8' })
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('Another kind of key')
    return { key, id: id.trim() }
  } catch {
    console.error('Apple push: APPLE_PUSH_KEY is not valid')
    return null
  }
}

let last: { from: number; id: string; key: KeyObject; token: string } | null = null
/** Counted from fixed times, so that all copies of this function change theirs together, and not each at will. */
const tokenFor = ({ key, id }: PushKey): string => {
  const from = Math.floor(Date.now() / 1_000 / TOKEN_EVERY_S) * TOKEN_EVERY_S
  if (last?.from === from && last.id === id && last.key.equals(key)) return last.token
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  const said = `${part({ alg: 'ES256', kid: id })}.${part({ iss: TEAM_ID, iat: from })}`
  const token = `${said}.${sign('sha256', Buffer.from(said), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
  last = { from, id, key, token }
  return token
}

export interface RoomPush {
  /** What the app got from Apple for this phone. */
  address: string
  nurseryId: string
  /** As its family named it. */
  room: string
  notice: Notice
}

/** 'gone': Apple says this address will never work again, so forget it. 'failed': may work another time. */
export type PushResult = 'sent' | 'gone' | 'failed'

/** One normal notification: it doesn't ring, and Sleep and other Focus modes keep it quiet. */
const contentOf = ({ nurseryId, room, notice }: RoomPush): string => JSON.stringify({
  aps: {
    alert: { title: room, body: notice === 'sound' ? 'Sound in the room.' : 'Motion in the room.' },
    sound: 'default',
    'interruption-level': 'active',
    'thread-id': nurseryId
  },
  // Which room a tap opens.
  nurseryId
})

/** Tells each of these phones, all over one connection. Never fails as a whole, and says nothing of whom it told. */
export const sendToPhones = async (key: PushKey, pushes: readonly RoomPush[], service = APPLE): Promise<PushResult[]> => {
  if (!pushes.length) return []
  const session = connect(service)
  // Every request that is still open fails by itself then.
  session.on('error', () => undefined)
  const limit = setTimeout(() => session.destroy(), ANSWER_LIMIT_MS)
  const send = (push: RoomPush): Promise<PushResult> => new Promise(resolve => {
    // Anything else would be another path at Apple.
    if (!/^[0-9a-f]{64,200}$/i.test(push.address)) return resolve('gone')
    const request = session.request({
      ':method': 'POST',
      ':path': `/3/device/${push.address}`,
      authorization: `bearer ${tokenFor(key)}`,
      'apns-topic': APP_ID,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1_000) + KEEP_FOR_S),
      // One for each room on the screen: the newest takes the place of the last.
      'apns-collapse-id': push.nurseryId
    })
    let status = 0
    let answer = ''
    request.setEncoding('utf8')
    request.on('response', headers => { status = headers[':status'] ?? 0 })
    request.on('data', (text: string) => { answer += text })
    request.on('error', () => undefined)
    request.on('close', () => {
      if (status === 200) return resolve('sent')
      const reason = /"reason"\s*:\s*"(\w+)"/.exec(answer)?.[1] ?? 'no answer'
      if (status === 410 || reason === 'BadDeviceToken') return resolve('gone')
      console.error(`Apple push failed: ${status} ${reason}`)
      resolve('failed')
    })
    request.end(contentOf(push))
  })
  try {
    return await Promise.all(pushes.map(push => send(push).catch((): PushResult => 'failed')))
  } finally {
    clearTimeout(limit)
    session.destroy()
  }
}

import { describe, expect, it } from 'vitest'
import { parsePairingPayload } from '../utils/monitorSecurity'
import { isUnnamedNursery, nurseryNameIn, suggestNurseryName, withNurseryName } from '../utils/nurseryNames'
import { parseNurseryNews } from '../utils/nurseryNews'
import { captureNotice, decodeCapture, encodeCapture, isReady, isUnsure, nurseryStatus, phonesWatching, presenceLabel, type NurseryStatusInput } from '../utils/nurseryStatus'

const idle: NurseryStatusInput = {
  setUp: true, connection: 'connected', viewerCount: 0, publishing: false, capture: 'ready', phones: 1, error: null
}
const say = (change: Partial<NurseryStatusInput>) => nurseryStatus({ ...idle, ...change })

describe('what a nursery says about itself', () => {
  it('is ready only when a parent opening the live view would get a picture', () => {
    expect(say({})).toMatchObject({ tone: 'ready', title: 'Ready' })
    expect(say({}).detail).toContain('off')
    for (const broken of [
      { setUp: false }, { capture: 'ask' }, { capture: 'blocked' }, { phones: 0 },
      // The setup check failed, or the microphone was taken, and nobody is watching.
      { failed: true }, { failed: true, viewerCount: 1 }, { asking: true }, { connection: 'offline' }, { connection: 'connecting' }, { connection: 'reconnecting' }, { connection: 'error' }
    ] as Partial<NurseryStatusInput>[]) {
      expect(say(broken).tone, JSON.stringify(broken)).toBe('attention')
    }
  })

  it('names the camera alone while the room is still heard', () => {
    expect(say({ failed: true, cameraOnly: true, viewerCount: 1 })).toMatchObject({ tone: 'attention', title: 'Camera failed' })
    expect(say({ failed: true, cameraOnly: true, viewerCount: 1 }).detail).toContain('Parents have sound')
    for (const connection of ['reconnecting', 'connecting', 'error'] as const) {
      expect(say({ failed: true, cameraOnly: true, viewerCount: 1, connection }).detail).not.toContain('Parents have')
      expect(say({ capture: 'blocked', cameraRefused: true, viewerCount: 1, connection }).detail).not.toContain('Parents have')
    }
    expect(say({ failed: true, viewerCount: 1 }).title).toBe('Camera or microphone failed')
    expect(presenceLabel({ online: true, lastSeenAt: null, capture: 'camera' })).toBe('On · sound only, camera failed')
    expect(decodeCapture(encodeCapture('camera'))).toBe('camera')
    const refused = { capture: 'blocked', cameraRefused: true } as const
    expect(say({ ...refused, viewerCount: 1 })).toEqual({ tone: 'attention', title: 'Camera blocked', detail: 'Parents have sound, but no picture. Tap, then tap Allow camera and microphone.' })
    expect(say(refused).detail).not.toContain('Parents have')
    // Only while the sound really reaches someone: over LiveKit, or directly without the internet.
    for (const gone of [{ failed: true, cameraOnly: true }, refused]) {
      const lost = { ...gone, viewerCount: 1, connection: 'reconnecting', direct: true } as const
      expect(say(lost).detail).not.toContain('Parents have')
      expect(say({ ...lost, directSound: true }).detail).toContain('Parents have sound, but no picture.')
      expect(say({ ...lost, connection: 'offline', directSound: true }).detail).toContain('Parents have sound, but no picture.')
    }
    expect(presenceLabel({ online: true, lastSeenAt: null, capture: 'camera-blocked' })).toBe('On · sound only, camera blocked')
    expect(decodeCapture(encodeCapture('camera-blocked'))).toBe('camera-blocked')
  })

  it('knows that phones on the home Wi-Fi watch without internet', () => {
    expect(say({ connection: 'offline', direct: true, publishing: true, viewerCount: 1 })).toMatchObject({ tone: 'live', detail: 'On the home Wi-Fi only · 1 watching' })
    expect(say({ connection: 'offline', direct: false }).tone).toBe('attention')
  })

  it('says "not sure yet", not that something is wrong, while it cannot promise', () => {
    for (const unknown of [{ capture: 'unsure' }, { phones: null }] as Partial<NurseryStatusInput>[]) expect(say(unknown).tone).toBe('unsure')
    expect(say({ capture: 'unsure' }).title).toBe('Camera not confirmed yet')
    for (const text of [say({ capture: 'unsure' }).detail, captureNotice(false, true)]) expect(text).toMatch(/may well/)
    expect(isUnsure({ online: true, capture: 'unsure' })).toBe(true)
    expect(isUnsure({ online: true, capture: 'failed' })).toBe(false)
  })

  it('says streaming only while the camera and microphone are being sent', () => {
    expect(say({ viewerCount: 2, publishing: true })).toMatchObject({ tone: 'live', title: 'Streaming' })
    expect(say({ viewerCount: 1 }).tone).toBe('attention')
    // The tracks outlive a dropped connection, and a silenced one looks live.
    for (const broken of [{ connection: 'reconnecting' }, { connection: 'offline' }, { connection: 'connecting' }, { failed: true }] as const) {
      expect(say({ viewerCount: 1, publishing: true, ...broken }).tone, JSON.stringify(broken)).toBe('attention')
    }
  })

  it('names the permission, not the error it caused', () => {
    expect(say({ connection: 'error', capture: 'blocked', viewerCount: 1, error: 'NotAllowedError' }).title).toBe('Camera or microphone blocked')
  })

  it('counts phones that can watch this nursery, not removed ones or other devices', () => {
    const device = (change: object) => ({ role: 'owner', revokedAt: null, ...change }) as never
    expect(phonesWatching([device({}), device({ revokedAt: '2026-12-01T00:00:00Z' }), device({ role: 'monitor' }), device({ nurseryNames: ['Leo'] })], 'Maya')).toBe(1)
  })
})

describe('an iPad that is out of LiveKit while nobody watches', () => {
  it('says what it would say in LiveKit', () => {
    for (const extra of [{}, { capture: 'unsure' as const }, { phones: 0 }, { failed: true }, { viewerCount: 1 }]) {
      const input = { setUp: true, viewerCount: 0, publishing: false, capture: 'ready' as const, phones: 1, error: null, ...extra }
      expect(nurseryStatus({ ...input, connection: 'asleep' })).toEqual(nurseryStatus({ ...input, connection: 'connected' }))
    }
  })
})

describe('on or off, on the phone', () => {
  const now = Date.parse('2026-12-24T12:00:00Z')
  it('never makes a device that is off, or unknown, look ready', () => {
    // From before it said how its camera is.
    expect(presenceLabel({ online: true }, false, now)).toBe('On')
    expect(presenceLabel({ online: true, capture: 'ready' }, false, now)).toBe('Ready')
    for (const capture of ['ask', 'unsure', 'blocked', 'failed'] as const) {
      expect(presenceLabel({ online: true, capture }, false, now)).toMatch(/^On · /)
      expect(isReady({ online: true, capture })).toBe(false)
    }
    // The last check failed.
    expect(presenceLabel({ online: true, capture: 'ready' }, true, now)).toBe('Can’t check right now')
    expect(isReady({ online: true, capture: 'ready' }, true)).toBe(false)
    expect(isReady({ online: true })).toBe(false)
    expect(isReady({ online: true, capture: 'ready' })).toBe(true)
    expect(presenceLabel({ online: false, lastSeenAt: '2026-12-24T11:55:00Z' }, false, now)).toBe('Off · last seen 5 min ago')
    expect(presenceLabel({ online: false, lastSeenAt: null }, false, now)).toBe('Off')
    expect(presenceLabel({ online: null, lastSeenAt: null }, false, now)).toBe('Can’t check right now')
  })
})

describe('the nursery name in a pairing code', () => {
  const link = `https://riselight.test/monitor/?invite=${'a'.repeat(43)}`
  it('survives odd names, stays out of what is sent to the server, and older apps still read the code', () => {
    for (const name of ["Leo's room", 'Zoë & Max #2', '双子の部屋']) {
      const named = withNurseryName(link, name)
      expect(nurseryNameIn(named)).toBe(name)
      expect(new URL(named).search).toBe(new URL(link).search)
      expect(parsePairingPayload(named)).toBe(parsePairingPayload(link))
    }
    expect(nurseryNameIn(link)).toBeNull()
    expect(nurseryNameIn('not a link')).toBeNull()
  })
  it('suggests names that differ from the old shared one', () => {
    expect(isUnnamedNursery(suggestNurseryName(() => 0.999))).toBe(false)
    expect(isUnnamedNursery('Nursery')).toBe(true)
  })
})

it('ignores messages it does not understand', () => {
  expect(decodeCapture(encodeCapture('blocked'))).toBe('blocked')
  expect(decodeCapture(new TextEncoder().encode('{"capture":"maybe"}'))).toBeNull()
  expect(decodeCapture(new Uint8Array([255]))).toBeNull()
  expect(parseNurseryNews('')).toBeNull()
})

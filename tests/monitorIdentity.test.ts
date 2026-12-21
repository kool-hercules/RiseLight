import { describe, expect, it } from 'vitest'
import { deviceIdFromIdentity, isMediaPurpose, mediaIdentity, uniqueDeviceCount } from '../utils/monitorIdentity'

const phone = '7837fa47-f652-44dd-8347-9b94a192692a'
const tablet = '8c020d16-a16c-4dc8-8f27-cc6b9157f77c'

describe('LiveKit media identities', () => {
  it('gives a device one identity per purpose', () => {
    expect(mediaIdentity(phone, 'audio')).toBe(`${phone}:audio`)
    expect(mediaIdentity(phone, 'video')).toBe(`${phone}:video`)
  })

  it('reads the device ID back out of either identity, and out of a legacy bare ID', () => {
    expect(deviceIdFromIdentity(`${phone}:audio`)).toBe(phone)
    expect(deviceIdFromIdentity(`${phone}:video`)).toBe(phone)
    expect(deviceIdFromIdentity(phone)).toBe(phone)
  })

  it('leaves an identity with an unknown suffix alone rather than guessing', () => {
    expect(deviceIdFromIdentity(`${phone}:screen`)).toBe(`${phone}:screen`)
  })

  it('counts an iOS parent with native audio and web video as one viewer', () => {
    expect(uniqueDeviceCount([`${phone}:audio`, `${phone}:video`])).toBe(1)
    expect(uniqueDeviceCount([`${phone}:audio`, `${phone}:video`, `${tablet}:video`])).toBe(2)
    expect(uniqueDeviceCount([])).toBe(0)
  })

  it('only accepts the two purposes', () => {
    expect(isMediaPurpose('audio')).toBe(true)
    expect(isMediaPurpose('video')).toBe(true)
    expect(isMediaPurpose('screen')).toBe(false)
    expect(isMediaPurpose(undefined)).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import { formatInviteCode, normalizeInviteCode } from '../utils/inviteCode'
import { joinInviteFromHash, offeredJoinInvite, offerJoinInvite, parseJoinPayload, takeOfferedJoinInvite } from '../utils/joinInvite'
import { describeMoment, nextElevenPm, sitterAccessEnd, sitterWindows } from '../utils/inviteChoices'
import { isInPersonRequest } from '../utils/pairingSlot'

const token = 'aB3_-'.repeat(8) + 'xyz'

describe('short invitation codes', () => {
  it('reads a code however it was typed', () => {
    for (const typed of ['RL-7K2M9-QXDPA', 'rl 7k2m9 qxdpa', '7K2M9QXDPA', ' rl–7k2m9–qxdpa ']) {
      expect(normalizeInviteCode(typed), typed).toBe('7K2M9QXDPA')
    }
    expect(normalizeInviteCode('RL-OIL00-00000')).toBe('0110000000')
    expect(normalizeInviteCode(formatInviteCode('7K2M9QXDPA'))).toBe('7K2M9QXDPA')
  })

  it('refuses anything else', () => {
    for (const typed of ['', '123456', 'RL-7K2M9', '7K2M9QXDPAA', '7K2M9QXDU!']) expect(normalizeInviteCode(typed), typed).toBeNull()
  })
})

describe('join links', () => {
  it('reads the token from the fragment, and whether it is for your own phone', () => {
    expect(joinInviteFromHash(`#i=${token}`)).toEqual({ token, forOwnPhone: false })
    expect(joinInviteFromHash(`#i=${token}&t=device`)).toEqual({ token, forOwnPhone: true })
    for (const hash of ['', '#', '#i=short', `#i=${token}<script>`, `#x=${token}`]) expect(joinInviteFromHash(hash), hash).toBeNull()
  })

  it('reads a link, the whole pasted message, or a code', () => {
    const link = `https://riselight.netlify.app/join/#i=${token}`
    expect(parseJoinPayload(link)?.token).toBe(token)
    expect(parseJoinPayload(`Join our family on RiseLight.\n${link}\nThanks`)?.token).toBe(token)
    expect(parseJoinPayload('rl-7k2m9-qxdpa')).toEqual({ code: '7K2M9QXDPA' })
  })

  it("leaves the nursery's own QR code to the pairing screen", () => {
    expect(parseJoinPayload(`https://riselight.netlify.app/monitor/?invite=${token}`)).toBeNull()
    expect(parseJoinPayload(token)).toBeNull()
  })

  it('hands an invitation over once', () => {
    offerJoinInvite({ token })
    expect(offeredJoinInvite.value).toEqual({ token })
    expect(takeOfferedJoinInvite()).toEqual({ token })
    expect(takeOfferedJoinInvite()).toBeNull()
  })
})

describe('invite choices', () => {
  const evening = new Date(2026, 11, 22, 18, 0)
  const late = new Date(2026, 11, 22, 22, 45)

  it('ends "tonight" at 11 pm, or tomorrow when that is nearly here', () => {
    expect(nextElevenPm(evening)).toEqual(new Date(2026, 11, 22, 23, 0))
    expect(nextElevenPm(late)).toEqual(new Date(2026, 11, 23, 23, 0))
    expect(sitterWindows(evening)[0].label).toBe('Tonight until 11 pm')
    expect(sitterWindows(late)[0].label).toBe('Tomorrow until 11 pm')
  })

  it('works out when a sitter loses access, and refuses a missing or past time', () => {
    expect(sitterAccessEnd('day', '', evening)).toEqual(new Date(2026, 11, 23, 18, 0))
    expect(sitterAccessEnd('week', '', evening)).toEqual(new Date(2026, 11, 29, 18, 0))
    expect(sitterAccessEnd('custom', '2026-12-24T09:30', evening)).toEqual(new Date(2026, 11, 24, 9, 30))
    expect(sitterAccessEnd('custom', '', evening)).toBeNull()
    expect(sitterAccessEnd('custom', '2026-12-22T17:59', evening)).toBeNull()
  })

  it('says when in words', () => {
    expect(describeMoment(new Date(2026, 11, 22, 23, 0), evening)).toBe('today at 11:00 PM')
    expect(describeMoment(new Date(2026, 11, 23, 9, 15), evening)).toBe('tomorrow at 9:15 AM')
    expect(describeMoment(new Date(2026, 11, 29, 9, 15), evening)).toBe('Tue, Dec 29 at 9:15 AM')
  })
})

describe('which requests belong in the nursery pairing slot', () => {
  it('takes in-person ones, and every one from a server that does not say', () => {
    expect(isInPersonRequest({})).toBe(true)
    expect(isInPersonRequest({ purpose: 'nursery_pairing' })).toBe(true)
    expect(isInPersonRequest({ purpose: 'member' })).toBe(false)
    expect(isInPersonRequest({ purpose: 'device' })).toBe(false)
  })
})

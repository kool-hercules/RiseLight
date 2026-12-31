import { describe, expect, it } from 'vitest'
import { nurseryStatus, type NurseryStatusInput } from '../utils/nurseryStatus'
import { noticeSign, noticeTrouble, reachesServer, type NoticesHere } from '../utils/roomNotice/noticeSign'

const sound: NoticesHere = { choice: 'sound', hears: true, sees: null, microphone: true, camera: false, waits: false }
const both: NoticesHere = { choice: 'sound and movement', hears: true, sees: true, microphone: true, camera: true, waits: false }
const ready: NurseryStatusInput = { setUp: true, connection: 'connected', viewerCount: 0, publishing: false, capture: 'ready', phones: 1, error: null }

describe('the sign in the room', () => {
  it('says nothing while no phone chose anything', () => {
    expect(noticeSign({ ...sound, choice: 'off' }, true)).toBeNull()
  })

  it.each([
    [sound, 'Phones are told of sound. The microphone is on.'],
    [both, 'Phones are told of sound and movement. The microphone and camera are on.'],
    [{ ...both, sees: 'dark' }, 'Too dark to see movement: phones are told of sound only. The microphone and camera are on.'],
    [{ ...both, sees: false, camera: false }, 'Can’t see: phones are told of sound only. The microphone is on.'],
    [{ ...both, hears: false, microphone: false }, 'Can’t hear: phones are told of movement only. The camera is on.'],
    [{ ...sound, hears: false }, 'Not working: phones aren’t told of sound. The microphone is on.'],
    [{ ...both, hears: false, sees: 'dark' }, 'Not working: phones aren’t told of sound and movement. The microphone and camera are on.'],
    [{ ...sound, hears: null }, 'Starting to look out for sound. The microphone is on.'],
    [{ ...sound, hears: null, microphone: false, waits: true }, 'Phones aren’t told of sound until this screen says Ready.']
  ] as [NoticesHere, string][])('says what works and what is on: %#', (here, words) => {
    expect(noticeSign(here, true)).toBe(words)
  })

  it('doesn’t claim that phones are told without internet, and still says what is on', () => {
    expect(noticeSign(both, false)).toBe('Phones can’t be told of sound and movement without internet. The microphone and camera are on.')
  })

  it('blames the internet only when our server can’t be reached, not when the microphone fails', () => {
    expect((['connected', 'asleep', 'error', 'offline', 'reconnecting', 'connecting'] as const).map(reachesServer)).toEqual([true, true, true, false, false, false])
  })

  it('doesn’t claim that phones are told while somebody watches, and still says what is on and what doesn’t work', () => {
    for (const here of [both, { ...both, sees: 'dark' as const }, { ...both, sees: false }, { ...both, hears: false }]) {
      expect(noticeSign(here, true, true)).toBe('Somebody is watching, so phones aren’t told. The microphone and camera are on.')
    }
    expect(noticeSign({ ...sound, hears: false, microphone: false }, true, true)).toBe('Not working: phones aren’t told of sound.')
  })

  it('takes the place of "Camera and microphone are off", and is added to everything else but Streaming', () => {
    const notice = noticeSign(sound, true)!
    expect(nurseryStatus({ ...ready, notice })).toEqual({ tone: 'ready', title: 'Ready', detail: notice })
    expect(nurseryStatus({ ...ready, failed: true, notice })).toEqual({ ...nurseryStatus({ ...ready, failed: true }), notice })
    const live = { ...ready, publishing: true, viewerCount: 1 }
    expect(nurseryStatus({ ...live, notice })).toEqual(nurseryStatus(live))
    expect(nurseryStatus({ ...ready, notice: null })).toEqual(nurseryStatus(ready))
  })

  it.each([
    [{ ...sound, hears: false }, 'Can’t hear the room'],
    [{ ...both, hears: false }, 'Can’t hear the room'],
    [{ ...both, hears: false, sees: false }, 'Can’t hear the room'],
    [{ ...both, sees: false }, 'Can’t see the room']
  ] as [NoticesHere, string][])('never says Ready above what doesn’t work: %#', (here, title) => {
    const notice = noticeSign(here, true)!
    const own = { notice, noticeTrouble: noticeTrouble(here) }
    expect(nurseryStatus({ ...ready, ...own })).toEqual({ tone: 'attention', title, detail: notice })
    // Something worse keeps its own title.
    expect(nurseryStatus({ ...ready, failed: true, ...own })).toEqual({ ...nurseryStatus({ ...ready, failed: true }), notice })
  })

  it('asks for a tap where that would help, and not where the microphone is broken', () => {
    expect(noticeTrouble({ ...both, sees: false, needsTap: 'camera' })).toBe('ask')
    expect(noticeTrouble({ ...both, hears: false, needsTap: 'microphone' })).toBe('ask')
    expect(noticeTrouble({ ...both, hears: false, sees: false, needsTap: 'camera' })).toBe('failed')
  })

  it('stays Ready while it works, is too dark, only begins or is off', () => {
    for (const here of [sound, both, { ...both, sees: 'dark' as const }, { ...both, hears: null, sees: null }, { ...both, choice: 'off' as const, hears: false, sees: false }]) {
      expect(noticeTrouble(here)).toBeNull()
    }
  })
})

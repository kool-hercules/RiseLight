import { computed, onBeforeUnmount, readonly, ref, shallowReactive, watch, type Ref } from 'vue'
import type { LocalAudioTrack, LocalVideoTrack, Room } from 'livekit-client'
import type { Settings } from '../types'
import type { DeviceCredential, MonitorConnectionState } from '../types/monitor'
import { createHomeLine } from '../utils/connection/homeLine'
import { createIdleRest } from '../utils/connection/idleRest'
import { inLimit, ROOM_LIMIT_MS, TOKEN_LIMIT_MS } from '../utils/inLimit'
import { checkConnection, getDirectAccess, getMediaToken, getNoticeChoice, MonitorApiError, sendRoomNotice } from '../utils/monitorApi'
import { deviceIdFromIdentity, uniqueDeviceCount } from '../utils/monitorIdentity'
import { setNativeAudioMode } from '../utils/nativeMonitorAudio'
import { borrowForLiveKit, createNurseryCapture, type CaptureKind, type Copy } from '../utils/nurseryCapture'
import { holdNursery } from '../utils/nurseryHere'
import { CONTROL_TOPIC, decodeControl, encodeControl } from '../utils/roomControl/messages'
import type { Facing, Refusal } from '../utils/roomControl/messages'
import type { PhoneLine } from '../utils/roomControl/nursery'
import { createChoiceAsk, hasAlerts } from '../utils/roomNotice/askChoices'
import { encodeNotices, NOTICES_ATTRIBUTE, withNotices } from '../utils/roomNotice/noticeReport'
import { noticeTrouble } from '../utils/roomNotice/noticeSign'
import { createNoticeSender } from '../utils/roomNotice/sendNotice'
import { isSilent } from '../utils/silentSound'
import { isBusy, TALK_BACK_MS } from '../utils/talk/talkMessages'
import { parseNurseryNews } from '../utils/nurseryNews'
import { CAPTURE_ATTRIBUTE, CAPTURE_TOPIC, encodeCapture, type CaptureCheck, type CapturePermission, type CaptureReport } from '../utils/nurseryStatus'
import { canOpenQuietly, captureClosed, captureOpened, capturePermission, captureRefused, captureWaitInterrupted, captureWorked, lookAtCheck, willAsk } from '../utils/capturePermission'
import { canStreamDirectly, useDirectStreams } from './useDirectStreams'
import { useLostSoundRing } from './useLostSoundRing'
import { useMonitorCredential } from './useMonitorCredential'
import { hasPhone } from './useMonitorFamily'
import { useMonitorDevices } from './useMonitorDevices'
import { useNurseryIdentity } from './useNurseryIdentity'
import { useRoomNotices } from './useRoomNotices'
import { useRoomSpeaker } from './useRoomSpeaker'

/** How often a waiting phone is told that the camera needs a tap here. */
export const WAITING_MS = 3_000
/** Opening takes less than this unless somebody has to answer first. A slow camera isn't a question.
 * All less than OPEN_LIMIT_MS: a request given up on must already count as waiting for permission, not as broken. */
const ASKING_MS: Record<CapturePermission, number> = { ask: 1_500, blocked: 1_500, unsure: 4_000, ready: 8_000 }
/** Checks in a row that find a track muted by the system. Browsers mute one briefly as it starts. */
const MUTED_CHECKS = 3
/** Checks in a row in which not one more byte of sound was sent. */
const UNSENT_CHECKS = 3
/** Checks between looks for digital silence, which take up to a second. */
const ZEROS_EVERY = 10
const FIRST_REPAIR_MS = 15_000
const LONGEST_REPAIR_MS = 10 * 60_000
const HEALTHY_MS = 2 * 60_000
/** How often an idle nursery looks at its permission again. Nothing is opened or sent. */
const RECHECK_MS = 60_000
/** And while the website isn't on Allow, so that somebody who changes that sees it here. */
const RECHECK_SETTING_MS = 10_000

// How long the camera or microphone may take to open, for us or for LiveKit
// sending them again after a reconnect.
const OPEN_LIMIT_MS = 10_000
/** Nobody has watched for this long: a phone that only changed paths is back by then. */
const START_OVER_AFTER_MS = 10_000
/** Browsers may keep a camera silent for a moment at the start. */
const PICTURE_LIMIT_MS = 3_000
/** An iPad called back to LiveKit is there well within this. */
export const SLOW_RETURN_MS = 10_000
const WAITING_FOR_PERMISSION = 'The camera or microphone is waiting for permission'
/** Why a request ends that somebody here has replaced: Monitor switched off, or Allow tapped. */
const FORGOTTEN = new Error(WAITING_FOR_PERMISSION)

// The iPad has one audio session, and a page that was left switches it back a
// moment later. By then the next one may have its microphone on, which that
// would silence: only who asked for the microphone last may switch it back.
let sessionUser: symbol | null = null

const facingOf = (track: MediaStreamTrack | undefined): Facing | null => {
  const mode = track?.getSettings?.().facingMode
  return mode === 'user' || mode === 'environment' ? mode : null
}
/** The whole of a turn to another camera, with the old one coming back. A phone gives up after 45 s. */
const TURN_LIMIT_MS = 30_000
const givesPicture = async (track: MediaStreamTrack): Promise<boolean> => {
  if (track.muted) await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, PICTURE_LIMIT_MS)
    track.addEventListener('unmute', () => { clearTimeout(timer); resolve() }, { once: true })
  })
  return !track.muted && track.readyState !== 'ended'
}

export const useMonitorPublisher = (settings: Readonly<Ref<Settings>>) => {
  const self = Symbol('publisher')
  const setAudioMode = (mode: 'light' | 'nursery'): Promise<void> => {
    if (mode === 'nursery') sessionUser = self
    else if (sessionUser && sessionUser !== self) return Promise.resolve()
    return setNativeAudioMode(mode)
  }
  const credentials = useMonitorCredential()
  const devices = useMonitorDevices()
  const identity = useNurseryIdentity()
  const state = ref<MonitorConnectionState>('disabled')
  const viewerCount = ref(0)
  const error = ref<string | null>(null)
  const cameraFacing = ref<Facing>('user')
  /** By a phone, until somebody chooses a camera here or the page is loaded again. Goes before what is chosen here, and leaves it saved. */
  const turned = ref<Facing | null>(null)
  /** What the camera that was opened last says of itself. A computer's says nothing. */
  let facesNow: Facing | null = null
  /** The same, for phones: not before a camera they asked for has proven itself. */
  const facing = ref<Facing | null>(null)
  /** The camera is out of the queue's hands: what is published meanwhile is only the microphone. */
  let turning = false
  /** What a phone asked for, until it is done. */
  let turn: { over: boolean; chosen: boolean; done: Promise<unknown> } | null = null
  /** Opened for that, and to be sent now. */
  let proven: LocalVideoTrack | null = null
  /** What was chosen here when a phone last turned it. */
  let chosenThen: string | null = null
  const cameraCount = ref(0)
  let phoneAsked = false
  /** A phone that may change this room asks about it. Until then nothing looks for a second camera. */
  const lookForCameras = async (): Promise<void> => {
    phoneAsked = true
    if (cameraCount.value <= 1) cameraCount.value = await devices.countCameras().catch(() => 0)
  }
  // Browsers tell only once the camera has been on.
  watch(facing, () => { if (phoneAsked) void lookForCameras() })
  const noteFacing = (track: MediaStreamTrack | undefined): void => {
    facesNow = facingOf(track)
    if (!turning) facing.value = facesNow
  }
  // Both the camera and the microphone are being sent.
  const publishing = ref(false)
  // Whether they will open when a parent joins, with nobody here to tap Allow.
  const capture = ref<CapturePermission>('ask')
  const lastCheck = ref<CaptureCheck | null>(null)
  // They would not open the last time, or stopped, for another reason. Kept
  // until they open again: nobody watching doesn't make them work.
  const failures = shallowReactive(new Set<CaptureKind>())
  /** Those that were refused, until they open again. */
  const refused = shallowReactive(new Set<CaptureKind>())
  // Requests the browser seems to be waiting for somebody to allow. There can
  // be several: one is given up on after a while, but stays on the screen.
  const prompts = shallowReactive(new Map<symbol, CaptureKind | null>())
  const asking = computed(() => prompts.size > 0)
  // The system has silenced a live track (a call, another app).
  const interrupted = ref<CaptureKind | null>(null)
  /** On, but the system gives nothing from them, and reopening them could put a question on the screen. */
  const silenced = shallowReactive(new Set<CaptureKind>())
  /** The microphone is on, as far as anybody says, but nothing from it leaves this device. */
  const unsent = ref(false)
  // So it was found, and no sound has been sent since. Nobody watching doesn't
  // make it work, and neither does opening it again.
  const soundless = ref(false)
  const failed = computed(() => failures.size > 0 || silenced.size > 0 || soundless.value || interrupted.value !== null)
  /** Only the camera: the room is still heard. */
  const cameraOnly = computed(() => failed.value && !soundless.value && [...failures, ...silenced, interrupted.value ?? 'video'].every(kind => kind === 'video'))
  /** Only the camera was refused, and nothing is wrong with the microphone: the room is still heard. */
  const cameraRefused = computed(() => capture.value === 'blocked' && refused.has('video') && !soundless.value &&
    [...refused, ...failures, ...silenced, interrupted.value ?? 'video'].every(kind => kind === 'video'))
  // Monitoring was on before this device was set up.
  let awaitingSetUp = false
  let room: Room | null = null
  let videoTrack: LocalVideoTrack | null = null
  let audioTrack: LocalAudioTrack | null = null
  let previewTrack: LocalVideoTrack | null = null
  let previewElement: HTMLVideoElement | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectAttempt = 0
  let disposed = false
  // Every connect() takes a number; disconnect() takes one too. A connect
  // whose number is no longer the latest was overtaken (switched off,
  // unmounted, or replaced by a newer connect) and must stop at its next step.
  let connectAttempt = 0
  // The room the live tracks were published to, so they are unpublished from
  // that room even after `room` has moved on.
  let publishedTo: Room | null = null

  // Direct streaming on the home Wi-Fi is on for this family, or alerts are, which
  // a phone may choose at any moment. LiveKit then sends copies of the camera and
  // microphone; otherwise it opens and owns them.
  let shared = false
  // Every camera and microphone that is sent anywhere is opened by openFresh().
  const owner = createNurseryCapture({
    open: kind => openFresh(kind, sharedAnswered),
    opening: () => readySession(),
    mayReopen: kind => canOpenQuietly(kind),
    opens: kind => opens(kind),
    silenced: (kind, silent) => { if (silent) silenced.add(kind); else silenced.delete(kind) },
    reshaped: () => notices.lookAfresh(),
    allOff: () => {
      // After leaving the page, another publisher may have opened them again.
      if (!disposed) released()
      void serial(async () => {
        if (!owner.inUse() && !videoTrack && !audioTrack && !previewTrack) await setAudioMode('light')
      })
    }
  })
  // iOS: microphone capture needs the record-capable audio session. Left alone
  // while the microphone runs, for LiveKit or for a phone on the home Wi-Fi.
  const readySession = async (): Promise<void> => {
    if (!audioTrack && !owner.inUse('audio')) await setAudioMode('nursery')
  }
  // A parent talks to the room from a phone. Everyone is sent something else
  // meanwhile, or the microphone here would send the voice back (utils/talk).
  let standIn: MediaStreamTrack | null = null
  const muffleLiveKit = async (): Promise<void> => {
    await audioTrack?.sender?.replaceTrack(standIn ?? audioTrack.mediaStreamTrack)
  }
  const talk = useRoomSpeaker({
    muffle: async instead => {
      standIn = instead
      // What was sent meanwhile says nothing of the microphone (checkSent).
      lastSent = null
      await Promise.all([streams.muffle(instead), (instead ? muffleLiveKit() : inLimit(muffleLiveKit(), TALK_BACK_MS, () => undefined)).catch(cause => {
        if (instead) throw cause
        // Phones must never be left with it: the microphone is sent afresh, and
        // until it is, they are told that they don't hear the room.
        return serial(async () => {
          await stopPublishingNow(false, 'audio')
          await syncPublishingNow()
        }).catch(() => undefined)
      })])
    },
    microphone: () => audioTrack?.mediaStreamTrack ?? streams.microphone(),
    ownSound: () => notices.relearn(),
    changed: () => streams.sayTalk(),
    ask: async () => {
      const credential = credentials.credential.value
      return credential ? (await getDirectAccess(credential)).talk === true : false
    }
  })
  /** Something hints that a phone was removed, or that our server changed its mind. */
  const recheckAccess = (): void => {
    streams.recheck()
    // With phones streamed to, the same answer says both.
    if (!streams.phones.value.length) talk.recheck()
  }
  /** What phones ask to change, whichever way it comes (useRoomControl.ts). */
  let heardPhone = (_line: PhoneLine, _message: unknown): void => undefined
  const streams = useDirectStreams({
    talk: talk.direct,
    mayTalk: on => talk.stillOn(on),
    wanted: () => wantsDirect(),
    openMedia: (kind, gone) => openForDirect(kind, gone),
    mayAskAgain: kind => canOpenQuietly(kind),
    // Without LiveKit, it is where a phone looks for it as long as it is here.
    inLiveKit: () => homeOnly || room?.state === 'connected',
    control: (line, message) => heardPhone(line, message),
    lineOpened: () => notices.backOnline(),
    line: {
      pass: pass => {
        rest.pass(pass)
        // Our server no longer gives this family the service, which was all it had.
        if (homeOnly && pass === null) scheduleReconnect()
      },
      heard: (news, capture) => (homeOnly ? home : rest).heard(news, capture),
      lost: () => (homeOnly ? home.lost() : rest.lineLost()),
      welcome: () => { if (homeOnly) home.opened() },
      homeOnly: () => homeOnly,
      // With a room, its end would say so. This asks, and hears why.
      refused: () => { if (homeOnly) void connect() }
    }
  })
  // Everyone watching, once each: a phone changing paths is briefly on both.
  const watching = computed(() => {
    const phones = streams.phones.value
    if (!phones.length) return viewerCount.value
    const inRoom = new Set(viewerCount.value && room ? Array.from(room.remoteParticipants.keys(), deviceIdFromIdentity) : [])
    return viewerCount.value + phones.filter(device => !inRoom.has(device)).length
  })
  /** Everyone watching is sent both the camera and the microphone. */
  const sending = computed(() => publishing.value || (viewerCount.value === 0 && streams.complete.value))

  // Tells phones of sound and movement while nobody watches.
  const mayNotice = (): boolean => wantsDirect() && document.visibilityState === 'visible' && !previewElement
  /** One being opened for that, until it is lent or closed again. */
  let borrowing: Promise<unknown> | null = null
  /** Last opened for that alone. What is wrong with them then is no trouble any more once alerts are off. */
  const onlyForNotices = new Set<CaptureKind>()
  const notices = useRoomNotices({
    mayRun: mayNotice,
    mayOpen: kind => canOpenQuietly(kind),
    borrow: async (kind, gone) => {
      // What LiveKit opened for itself is closed first: Safari won't open a microphone beside it.
      await queue
      if (!mayNotice()) throw new Error('Monitoring is off')
      if (!owner.inUse(kind) && !failures.has(kind) && !refused.has(kind) && !silenced.has(kind)) onlyForNotices.add(kind)
      const taking = owner.borrow(kind, gone).then(copy => {
        if (mayNotice()) return copy
        copy.giveBack()
        throw new Error('No longer wanted')
      })
      borrowing = taking
      const copy = await taking
      // Nobody is here at night to tap Allow after a refusal that was only a passing one.
      refusalOver()
      return copy
    },
    watched: () => watching.value > 0,
    // Until phones have the microphone back, however the voice comes.
    ownVoice: () => isBusy(talk.direct.state()),
    tell: notice => phones.tell(notice)
  })
  const phones = createNoticeSender({
    to: () => credentials.credential.value,
    // Tried again only while a phone still wants it, none is watching, and this is still the same room.
    wanted: (notice, from) => {
      const now = credentials.credential.value
      return watching.value === 0 && from?.role === 'monitor' && now?.monitorId === from.monitorId && now.householdId === from.householdId &&
        (notice === 'motion' ? notices.choice.value === 'sound and movement' : notices.choice.value !== 'off')
    },
    send: async (from, notice, signal) => {
      if (!from) return false
      const answered = choices.begin()
      const { taken, ...answer } = await sendRoomNotice(from, notice, signal)
      if (isStill(from)) {
        notices.passedOn(taken)
        answered(answer)
      }
      return taken
    }
  })
  // The internet is back. Out of LiveKit, the line to the connection service says so (`lineOpened`).
  watch(state, now => { if (now === 'connected') notices.backOnline() })
  /** This is still the same room. */
  const isStill = (from: DeviceCredential): boolean => {
    const now = credentials.credential.value
    return now?.role === 'monitor' && now.deviceId === from.deviceId && now.monitorId === from.monitorId && now.householdId === from.householdId
  }
  /** This family has alerts at all. Only then does this iPad say anything of them. */
  const alertsHere = ref(false)
  const choices = createChoiceAsk({
    ask: async signal => {
      const from = credentials.credential.value
      if (from?.role !== 'monitor') throw new Error('Not set up')
      return getNoticeChoice(from, signal)
    },
    heard: answer => {
      const own = credentials.credential.value?.role === 'monitor'
      alertsHere.value = own && hasAlerts(answer)
      // What LiveKit opened for itself would be in the way: it starts over with copies.
      // Not under somebody who watches, and nobody is told meanwhile anyway.
      if (!answer.noticesUnknown) startsOver = Boolean(own && answer.notices && !shared)
      if (startsOver) return startOver()
      if (!own || !answer.noticesUnknown) notices.choose(own ? answer.notices ?? 'off' : 'off')
    },
    lapsed: notices.lapse
  })
  let startsOver = false
  let startingOver: ReturnType<typeof setTimeout> | undefined
  const startOver = (): void => {
    clearTimeout(startingOver)
    if (startsOver && watching.value === 0) void connect()
  }
  // A phone that changes paths, or loses its connection for a moment, comes straight back.
  watch(watching, count => {
    clearTimeout(startingOver)
    if (count === 0 && startsOver) startingOver = setTimeout(startOver, START_OVER_AFTER_MS)
  })
  onBeforeUnmount(() => clearTimeout(startingOver))
  /** What phones chose was for another room, or nobody may be told any more. */
  const endNotices = (): void => {
    startsOver = false
    choices.stop()
    notices.choose('off')
  }
  watch(notices.choice, choice => {
    if (choice !== 'off') return
    for (const kind of onlyForNotices) for (const trouble of [failures, refused, silenced]) trouble.delete(kind)
    refusalOver()
  }, { flush: 'sync' })

  // Out of LiveKit while nobody watches, where our server allows it. Only while
  // this screen would say Ready, so that is what a sleeping iPad always is.
  // Except where phones want to be told of sound: the microphone is on all night
  // then, and trouble with it is no reason to be in LiveKit, which could cost
  // hours of it. The connection service tells phones of it instead (`trouble`).
  const rest = createIdleRest({
    mayRest: () => wantsDirect() && navigator.onLine && document.visibilityState === 'visible' && watching.value === 0 &&
      !videoTrack && !audioTrack && !previewTrack &&
      (notices.choice.value === 'off'
        ? capture.value === 'ready' && !asking.value && !failed.value && !owner.inUse()
        : capture.value === 'ready' || capture.value === 'blocked'),
    inLiveKit: () => room?.state === 'connected',
    lineOpen: streams.lineOpen,
    say: streams.say,
    trouble: () => alertsHere.value ? withNotices(reported.value, notices.report.value) : reported.value === 'ready' ? null : reported.value,
    check: checkConnection,
    leave: () => {
      const closing = room
      room = null
      viewerCount.value = 0
      state.value = 'asleep'
      closing?.disconnect()
    },
    join: () => { void connect() }
  })
  /** This family watches on the home Wi-Fi alone: there is no room to be in (utils/connection/homeLine.ts). */
  let homeOnly = false
  const home = createHomeLine({
    say: streams.say,
    lineOpen: streams.lineOpen,
    trouble: () => reported.value === 'ready' ? null : reported.value,
    reachable: now => {
      if (!homeOnly || disposed || !settings.value.monitorEnabled) return
      if (now) error.value = null
      state.value = now ? 'asleep' : navigator.onLine ? 'reconnecting' : 'offline'
    },
    askAgain: () => { void connect() }
  })
  /** No phone was ever linked, and there is no place for new families now: nothing could find this iPad, so it needs no line. */
  let waitsForPhone = false
  const leaveHome = (): void => {
    home.stop()
    homeOnly = waitsForPhone = false
  }
  // Only this iPad can approve the first one, so it knows at once.
  watch(hasPhone, linked => {
    if (linked && waitsForPhone) void connect()
  })
  watch(watching, count => {
    if (count === 0) return
    rest.stirred()
    // Whoever watches sees for themselves, however short the look is.
    phones.drop()
  }, { flush: 'sync' })
  // Off ends it for good, also if alerts are on again a moment later.
  watch(notices.choice, choice => { if (choice === 'off') phones.drop() }, { flush: 'sync' })

  const liveKit = () => import('livekit-client')

  // A chosen camera wins; otherwise the front/back flip decides. A pinned
  // 15 fps stops auto-exposure lengthening exposure in a dark room, so the
  // frame rate is a range that may drop to 5 fps. `plain` is the fixed-15
  // fallback for browsers that reject the range.
  const videoOptions = (plain = false) => ({
    ...(devices.cameraId.value && !turned.value ? { deviceId: { exact: devices.cameraId.value } } : { facingMode: turned.value ?? cameraFacing.value }),
    frameRate: plain ? 15 : { ideal: 15, max: 15, min: 5 }
  })

  // Not `instanceof Error`: a rejection can be a plain object (or a DOMException
  // from another realm), so go by its name or its `constraint` field.
  const isOverconstrained = (cause: unknown): boolean =>
    (cause as { name?: unknown } | null | undefined)?.name === 'OverconstrainedError' || 'constraint' in Object(cause)

  // Every camera capture goes through here: try the range, and on an
  // OverconstrainedError retry once with the plain value so capture never fails
  // just because of the frame-rate range. Callers are already in the serial
  // queue (or the device-switch watcher), and the retry runs inline within the
  // same task, so no other capture can interleave.
  const withFrameRateFallback = async <T>(
    resolution: { width: number; height: number },
    run: (options: ReturnType<typeof videoOptions> & { resolution: typeof resolution }) => Promise<T>
  ): Promise<T> => {
    try {
      return await run({ ...videoOptions(), resolution })
    } catch (cause) {
      if (!isOverconstrained(cause)) throw cause
      return run({ ...videoOptions(true), resolution })
    }
  }
  // Room sound with no echo cancellation or noise suppression (both gate or
  // duck quiet sounds), so quiet stirring stays audible. Automatic gain
  // control is ON: a measured iPad (Chrome) nursery peaked near -76 dBFS with
  // it off, about 30 dB too quiet to hear. AGC lifts the level without gating.
  // (Testing nursery and parent on one computer will echo.)
  const audioOptions = () => ({
    ...(devices.microphoneId.value ? { deviceId: { exact: devices.microphoneId.value } } : {}),
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: true,
    channelCount: 1
  })

  // Publishing, previews and the iOS audio-session switches run one at a
  // time. An iOS parent joins twice within milliseconds (native audio + web
  // video); without this, both joins could pass the `!videoTrack` check and
  // publish (and leak) a second camera and microphone.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task)
    queue = run.catch(() => undefined)
    return run
  }

  const isRefusal = (cause: unknown): boolean =>
    ['NotAllowedError', 'SecurityError'].includes(String((cause as { name?: unknown } | null | undefined)?.name))

  // ---- Every request for the camera or microphone, and what became of it ----
  // openDevice() is the only way to one. It records that something opened, was
  // refused, failed or still waits; captured() and released() record the rest.
  // One that is running already is borrowed, which proves nothing new.

  /** Both work. */
  const captured = (): void => {
    failures.clear()
    refused.clear()
    // Whatever still waits was asked before this, and no longer matters. Unless
    // what runs gives nothing: then it is what everybody waits for, and only the
    // device itself opening ends it (deviceOpened).
    if (!failed.value) {
      prompts.clear()
      unanswered.clear()
    }
    refusedHere = false
    captureWorked()
    void checkCapture()
    notices.again()
  }
  watch(streams.complete, both => { if (both) captured() })
  /** This one opened, whatever the other does. Earlier requests for it no longer matter. */
  const timesOpened: Record<CaptureKind, number> = { audio: 0, video: 0 }
  const deviceOpened = (kind: CaptureKind): void => {
    timesOpened[kind]++
    failures.delete(kind)
    refused.delete(kind)
    for (const [prompt, asked] of prompts) if (asked === kind) prompts.delete(prompt)
    for (const [opening, asked] of unanswered) if (asked === kind) unanswered.delete(opening)
    captureOpened()
    streams.opened(kind)
    if (kind === 'audio') streams.captureWorks(true)
  }
  /** The refusal came while it was allowed, and not from an earlier visit. */
  let refusedHere = false
  /** It was only a passing one, if none is left. The browser is asked what is so now. */
  const refusalOver = (): void => {
    if (!refusedHere || refused.size > 0) return
    refusedHere = false
    captureWorked()
    void checkCapture()
  }
  const captureFailed = (kind: CaptureKind, cause: unknown): void => {
    // Asked for alerts, which were turned off meanwhile.
    if (onlyForNotices.has(kind) && notices.choice.value === 'off') return
    if (!isRefusal(cause)) {
      failures.add(kind)
      return
    }
    failures.delete(kind)
    refused.add(kind)
    if (capture.value !== 'blocked') refusedHere = true
    capture.value = 'blocked'
    captureRefused()
  }
  const released = (): void => {
    if (videoTrack || audioTrack || previewTrack || owner.inUse()) return
    captureClosed()
    void checkCapture()
  }

  /** Something is being opened. Slow means somebody has to answer first. Call the result when it is over. */
  const waiting = (kind: CaptureKind | null): (() => void) => {
    const prompt = Symbol('prompt')
    const asked = timesForgotten
    const timer = setTimeout(() => { if (asked === timesForgotten) prompts.set(prompt, kind) }, willAsk() ? ASKING_MS.ask : ASKING_MS[capture.value])
    return () => {
      clearTimeout(timer)
      prompts.delete(prompt)
    }
  }
  const recorded = async <T>(kind: CaptureKind, open: () => Promise<T>): Promise<T> => {
    const before = timesOpened[kind]
    const over = waiting(kind)
    try {
      const opened = await open()
      deviceOpened(kind)
      return opened
    } catch (cause) {
      // Also with nobody watching any more. Not if it has opened since.
      // A shared one is opened only when it is off, whatever LiveKit was sending.
      if ((shared || !publishing.value) && timesOpened[kind] === before) captureFailed(kind, cause)
      throw cause
    } finally {
      over()
    }
  }

  // Requests that got no answer in time: a prompt nobody has tapped, or a
  // device that hangs. No failure: it may still be allowed. Kept for each
  // device, so that one doesn't hold up the other.
  const unanswered = new Map<Promise<unknown>, CaptureKind>()
  /** Those still within their time limit, to be ended early. */
  const inFlight = new Set<() => void>()
  const inTime = <T>(kind: CaptureKind, opening: Promise<T>, close: (opened: T) => void, answered: () => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let late = false
      const giveUp = (cause: Error): void => {
        late = true
        over()
        reject(cause)
      }
      const forget = (): void => giveUp(FORGOTTEN)
      const limit = setTimeout(() => {
        unanswered.set(opening, kind)
        giveUp(new Error(WAITING_FOR_PERMISSION))
      }, OPEN_LIMIT_MS)
      const over = (): void => {
        clearTimeout(limit)
        inFlight.delete(forget)
      }
      inFlight.add(forget)
      opening.then(opened => {
        over()
        if (!late) return resolve(opened)
        // Nobody is waiting for this one any more, but it does open now.
        close(opened)
        released()
        unanswered.delete(opening)
        answered()
      }, cause => {
        over()
        if (!late) return reject(cause)
        // Forgotten, or a later request has worked meanwhile.
        if (!unanswered.delete(opening) || (kind === 'video' ? videoTrack : audioTrack)) return
        if (kind === 'video' && audioTrack) cameraFailed(cause)
        else attemptFailed(cause)
      })
    })
  // Somebody here starts over, by switching Monitor off or tapping Allow.
  // Nothing asked before that may hold up what is asked next.
  let timesForgotten = 0
  const forgetRequests = (): void => {
    timesForgotten++
    unanswered.clear()
    prompts.clear()
    for (const forget of [...inFlight]) forget()
    if (captureTimer) clearTimeout(captureTimer)
    captureTimer = null
    captureFailures = 0
  }
  /** A request still open for one device must not hold up the other. */
  const isWaitingFor = (kind: CaptureKind): boolean => [...unanswered.values()].includes(kind)
  const mayOpen = async (kind: CaptureKind): Promise<boolean> => !isWaitingFor(kind) || await canOpenQuietly(kind)

  type Track = LocalVideoTrack | LocalAudioTrack
  /** `answered`: what to do if it opens after its time limit. It has been closed again by then. */
  const openFresh = async (kind: CaptureKind, answered: () => void): Promise<Track> => {
    const { createLocalAudioTrack, createLocalVideoTrack, VideoPresets } = await liveKit()
    const opened = await inTime<Track>(kind, recorded<Track>(kind, () => kind === 'video'
      ? withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack)
      : createLocalAudioTrack(audioOptions())), opened => opened.stop(), answered)
    if (kind === 'video') noteFacing(opened.mediaStreamTrack)
    return opened
  }
  let sharedAnswered = (): void => tryCapture()
  /** For LiveKit: a copy while phones may be sent the same one directly. */
  const openDevice = async (kind: CaptureKind, answered = tryCapture): Promise<Track> => {
    onlyForNotices.delete(kind)
    if (!shared) return openFresh(kind, answered)
    sharedAnswered = answered
    try {
      const created: Track = await borrowForLiveKit(owner, kind, () => restartEnded(created))
      return created
    } finally {
      sharedAnswered = tryCapture
    }
  }
  /** For the preview on this screen, which changes camera by itself and is never shared. */
  const openPreview = (open: () => Promise<LocalVideoTrack>): Promise<LocalVideoTrack> => {
    onlyForNotices.delete('video')
    return inTime('video', recorded('video', open), opened => opened.stop(), tryCapture)
  }
  /** For one that is open already, not shared, and changes to another device. */
  const reopenDevice = (kind: CaptureKind, track: Track, reopen: () => Promise<unknown>): Promise<unknown> =>
    inTime(kind, recorded(kind, reopen), () => { if (track !== videoTrack && track !== audioTrack && track !== previewTrack) track.stop() }, tryCapture)

  // Never prompts.
  let nextLook: ReturnType<typeof setTimeout> | null = null
  const checkCapture = async (): Promise<void> => {
    capture.value = await capturePermission()
    lastCheck.value = capture.value === 'unsure' ? lookAtCheck() : null
    // Again when the minutes left change, and at the moment the check is over.
    if (nextLook) clearTimeout(nextLook)
    nextLook = null
    if (disposed || !lastCheck.value) return
    const { state: known, left } = lastCheck.value
    const wait = known === 'asks' ? RECHECK_SETTING_MS : left === null ? null : left % 60_000 || 60_000
    if (wait !== null) nextLook = setTimeout(onVisible, wait)
  }

  // A parent with no picture or sound must hear why. The phone may still be
  // connecting when the first one goes out, so it repeats until everything
  // runs or nobody is watching. Older phones ignore it.
  // report() is the one place reports leave from. It reaches phones on both
  // paths: one that streams directly stays there while only the camera is gone.
  let waitingTimer: ReturnType<typeof setInterval> | null = null
  let mutedChecks = 0
  let troubled = false
  const report = (value: CaptureReport): void => {
    streams.tell(value)
    void room?.localParticipant.publishData(encodeCapture(value), { reliable: true, topic: CAPTURE_TOPIC }).catch(() => undefined)
  }
  let lastSent: { track: unknown; bytes: number; checks: number; looks: number } | null = null
  // Even a silent room sends a little. A phone on the home Wi-Fi alone checks what it hears itself.
  const checkSent = async (): Promise<void> => {
    const track = audioTrack
    if (!track || watching.value === 0) {
      lastSent = null
      unsent.value = false
      // Phones on the home Wi-Fi alone: the shared one gives sound again, and is sent.
      const heardDirectly = (): boolean => !audioTrack && viewerCount.value === 0 && streams.sound.value
      if (soundless.value && heardDirectly() && await owner.gives('audio') && heardDirectly()) soundless.value = false
      return
    }
    if (room?.state !== 'connected') return
    const before = lastSent?.track === track ? lastSent : null
    const looks = (before?.looks ?? 0) + 1
    const bytes = (await (track as { getSenderStats?: LocalAudioTrack['getSenderStats'] }).getSenderStats?.().catch(() => undefined))?.bytesSent
    // Digital silence is sent like any sound. `owner` looks for it in a shared one.
    const zeros = !shared && (soundless.value || looks % ZEROS_EVERY === 0) ? await isSilent(track.mediaStreamTrack) : false
    // While a parent talks it isn't the microphone that is sent.
    if (track !== audioTrack || watching.value === 0 || standIn) return
    const checks = before && bytes !== undefined && before.bytes === bytes ? before.checks + 1 : 0
    lastSent = { track, bytes: bytes ?? -1, checks, looks }
    unsent.value = checks >= UNSENT_CHECKS || zeros
    if (unsent.value) soundless.value = true
    else if (before && (bytes === undefined || bytes > before.bytes) && !track.mediaStreamTrack.muted) soundless.value = false
  }

  /** What LiveKit sends and the system gives nothing for. */
  const deadKinds = (): CaptureKind[] => (['audio', 'video'] as const).filter(kind =>
    (kind === 'audio' && unsent.value) || (interrupted.value !== null && (kind === 'audio' ? audioTrack : videoTrack)?.mediaStreamTrack?.muted))
  // While a call or another app has it, letting go of what is there would cost
  // the picture too, and what the system may yet give back.
  const opens = async (kind: CaptureKind, answered = (): void => undefined): Promise<boolean> => {
    const failedBefore = failures.has(kind)
    try {
      (await openFresh(kind, answered)).stop()
      return true
    } catch {
      // The one that is on may yet work again, and what is known of it stays.
      if (!failedBefore) failures.delete(kind)
      return false
    }
  }
  /** Closes them, for whoever sends next to open afresh. */
  const closeDead = async (kinds: CaptureKind[]): Promise<void> => {
    for (const kind of kinds) {
      if (shared) owner.renew(kind)
      else await stopPublishingNow(false, kind)
    }
    unsent.value = false
    interrupted.value = null
    mutedChecks = 0
    lastSent = null
  }
  /** Opens afresh those that do open. The other device goes on either way. `answered`: as for openFresh(). */
  const reopenDead = async (answered?: () => void): Promise<void> => {
    const dead = (): CaptureKind[] => [...new Set([...deadKinds(), ...silenced])].filter(kind => (!shared || owner.inUse(kind)) && !(turning && kind === 'video'))
    const ready: CaptureKind[] = []
    for (const kind of dead()) if (await opens(kind, answered)) ready.push(kind)
    // Some may have come back meanwhile.
    const closing = dead().filter(kind => ready.includes(kind))
    if (!closing.length) return
    // Until it runs again, even if the parent leaves first.
    for (const kind of closing) if (deadKinds().includes(kind)) failures.add(kind)
    await closeDead(closing)
    await syncPublishingNow()
  }
  // Nobody may be there to tap Try. Only where no question can come up, and
  // less and less often while it changes nothing.
  let repairs = 0
  let repairAt = 0
  let healthySince: number | null = null
  const repairDead = async (): Promise<void> => {
    const now = Date.now()
    if (!deadKinds().length) {
      healthySince ??= now
      if (now - healthySince >= HEALTHY_MS) repairs = 0
      return
    }
    healthySince = null
    // One that is shared, `owner` opens again by itself.
    if (shared || now < repairAt) return
    if (!(await Promise.all(deadKinds().map(kind => canOpenQuietly(kind)))).every(Boolean)) return
    repairAt = now + Math.min(LONGEST_REPAIR_MS, FIRST_REPAIR_MS * 2 ** repairs++)
    await serial(() => reopenDead())
  }
  const tellWatching = (): void => {
    void checkSent().then(repairDead).catch(() => undefined)
    if (watching.value === 0) {
      if (waitingTimer) clearInterval(waitingTimer)
      waitingTimer = null
      // Whatever took it may still have it when the next parent looks.
      if (interrupted.value) failures.add(interrupted.value)
      interrupted.value = null
      mutedChecks = 0
      troubled = false
      return
    }
    const [noPicture, noSound] = [videoTrack, audioTrack].map(track => track?.mediaStreamTrack?.muted)
    mutedChecks = noPicture || noSound ? mutedChecks + 1 : 0
    interrupted.value = mutedChecks < MUTED_CHECKS ? null : noSound ? 'audio' : 'video'
    // What is sent meanwhile may be a microphone that gives nothing, kept until a new one opens.
    const trouble = asking.value && (!sending.value || (failed.value && !cameraOnly.value)) ? 'ask'
      : failed.value ? cameraOnly.value ? 'camera' : 'failed'
        : sending.value || capture.value !== 'blocked' ? null : cameraRefused.value ? 'camera-blocked' : 'blocked'
    // Being sent again, and not known yet whether that helped: the next looks tell.
    const unproven = sending.value && soundless.value && !unsent.value && !failures.size && !silenced.size && !interrupted.value
    if (unproven) return
    if (trouble) report(trouble)
    else if (troubled && sending.value) report('ready')
    troubled = trouble !== null || (troubled && !sending.value)
  }
  watch([sending, watching], () => {
    if (watching.value > 0) waitingTimer ??= setInterval(tellWatching, WAITING_MS)
    // Who joins while it waits for a tap hears so now, not at the next look.
    if (sending.value || watching.value === 0 || asking.value) tellWatching()
  })

  // The phones' list asks the server, which reads this from the room, or from
  // the connection service while this iPad is out of it.
  const reported = computed<CaptureReport>(() => {
    if (asking.value) return 'ask'
    if (failed.value) return cameraOnly.value ? 'camera' : 'failed'
    if (cameraRefused.value) return 'camera-blocked'
    // Never Ready for a room that can't be heard.
    const trouble = noticeTrouble(notices.here.value)
    return capture.value === 'blocked' ? 'blocked' : trouble === 'both' ? 'failed' : trouble ?? capture.value
  })
  const announceCapture = (): void => {
    if (room?.state !== 'connected') return
    void room.localParticipant.setAttributes?.({ [CAPTURE_ATTRIBUTE]: reported.value }).catch(() => undefined)
  }
  // At once, and not at the next look: a parent is waiting for a picture nobody is sending.
  watch(() => [...prompts.values()].some(kind => kind !== 'video'), asks => streams.asking(asks))
  watch(asking, asks => { if (asks && watching.value > 0) tellWatching() })
  watch([reported, state], announceCapture)
  watch(reported, () => home.changed())
  let announced = false
  const announceNotices = (): void => {
    if (room?.state !== 'connected' || (!alertsHere.value && !announced)) return
    announced = alertsHere.value
    // An empty one takes it away.
    void room.localParticipant.setAttributes?.({ [NOTICES_ATTRIBUTE]: alertsHere.value ? encodeNotices(notices.report.value) : '' }).catch(() => undefined)
  }
  watch([() => encodeNotices(notices.report.value), alertsHere, state], announceNotices)

  const unpublish = async (from: Room, tracks: (Track | null)[]): Promise<void> => {
    for (const track of tracks) {
      if (!track) continue
      if (from.state === 'reconnecting') {
        // LiveKit is about to publish this track again. Unpublishing it now
        // would wait 15 s on the connection being closed, then make LiveKit
        // drop the new one and start over. Leave for a fresh room instead.
        if (from === room) void connect()
        break
      }
      await from.localParticipant.unpublishTrack(track).catch(() => undefined)
    }
  }

  // `releaseSession` is false when a restart (flip, re-preview) is about to
  // capture again, so iOS doesn't flip the audio session back and forth.
  // `only`: the other device goes on.
  const stopPublishingNow = async (releaseSession = true, only?: CaptureKind): Promise<void> => {
    // Stop the hardware first: an unpublish can be slow, and the camera and
    // microphone must not stay on while it runs.
    const from = publishedTo ?? room
    const video = only === 'audio' ? null : videoTrack
    const audio = only === 'video' ? null : audioTrack
    if (only !== 'audio') videoTrack = null
    if (only !== 'video') audioTrack = null
    if (!videoTrack && !audioTrack) publishedTo = null
    publishing.value = false
    video?.stop()
    audio?.stop()
    // Here, so a slow unpublish can't delay it.
    if (video || audio) released()
    if (from) await unpublish(from, [video, audio])
    if (releaseSession && !videoTrack && !audioTrack && !previewTrack && !owner.inUse()) await setAudioMode('light')
  }

  // LiveKit reopens the camera and microphone to publish them again after a full
  // reconnect. One that was stopped here meanwhile must not come back on.
  // That doesn't go through openDevice(), so one that did open is recorded here.
  const reopened = (track: LocalVideoTrack | LocalAudioTrack): void => {
    if (track !== videoTrack && track !== audioTrack) track.stop()
    else captureOpened()
  }

  // Nobody is there at night to try a busy camera or microphone again. After a
  // refusal, or while a prompt waits, only a parent joining asks again.
  const tryCapture = (): void => {
    if (viewerCount.value > 0 && !(videoTrack && audioTrack)) updateViewers()
  }
  let captureFailures = 0
  let captureTimer: ReturnType<typeof setTimeout> | null = null
  const retryCapture = async (cause: unknown, kind: CaptureKind): Promise<void> => {
    // Whoever started over asks again.
    if (cause === FORGOTTEN) return
    const asked = timesForgotten
    if ((isRefusal(cause) || isWaitingFor(kind)) && !await canOpenQuietly(kind)) return
    if (asked !== timesForgotten) return
    captureTimer ??= setTimeout(() => {
      captureTimer = null
      tryCapture()
    }, Math.min(30_000, 1_000 * 2 ** captureFailures++))
  }

  // Every failed attempt to send the microphone ends here, one that fails after
  // its time limit included. Without it nothing is monitored.
  const attemptFailed = (cause: unknown, target = room): void => {
    // Switched off (or the room replaced) mid-step: closing the room makes
    // the publish in flight fail, which is not an error worth showing.
    if (!target || !stillWantsPublishing(target)) return
    error.value = cause instanceof Error ? cause.message : 'Camera or microphone could not start'
    state.value = 'error'
    // Not `failed`: the devices' own failures are recorded already, and this may
    // be the network's.
    void retryCapture(cause, 'audio')
  }
  // The room is still heard, so monitoring goes on; only the picture is missing.
  const cameraFailed = (cause: unknown, target = room): void => {
    if (!target || !stillWantsPublishing(target)) return
    error.value = `Sound only: ${cause instanceof Error ? cause.message : 'the camera could not start'}`
    void retryCapture(cause, 'video')
  }
  // Every attempt that leaves both of them sending ends here.
  const attemptSucceeded = (): void => {
    captured()
    clearError()
    captureFailures = 0
  }
  const clearError = (): void => {
    error.value = null
    if (state.value === 'error' && room?.state === 'connected') state.value = 'connected'
  }

  // Publishing is wanted only for the current room of a monitor that is still
  // on and mounted, with someone watching. A publish starts only on a
  // connected room; the checks after each await (any await is a chance to be
  // switched off) let a brief LiveKit reconnect through, so a network blip
  // mid-step does not stop the camera.
  const stillWantsPublishing = (target: Room): boolean =>
    !disposed && settings.value.monitorEnabled && room === target && target.state !== 'disconnected' && viewerCount.value > 0
  const wantsPublishing = (target: Room): boolean => stillWantsPublishing(target) && target.state === 'connected'

  const syncPublishingNow = async (): Promise<void> => {
    const target = room
    // On a full reconnect LiveKit reports every parent gone, then publishes the
    // tracks again itself. Leave them to it: `Reconnected` brings us back here
    // with the parents who are really there.
    if (target?.state === 'reconnecting') return
    if (target?.state === 'connected') {
      const published = [...target.localParticipant.trackPublications.values()].map(({ track }) => track)
      // LiveKit could not publish one of them again: start over in a fresh room.
      if ([videoTrack, audioTrack].some(track => track && !published.includes(track))) {
        void connect()
        return
      }
    }
    // Only the signalling is down: what is being sent still arrives. `Reconnected`
    // brings us back here, to send whatever is missing.
    // Phones on the home Wi-Fi don't wait for this: they borrow from `owner`.
    if (target && target.state !== 'connected' && stillWantsPublishing(target)) return
    if (!target || !wantsPublishing(target)) {
      await stopPublishingNow()
      return
    }
    try {
      await publishTo(target)
    } catch (cause) {
      // Never leave a track open that may not have been published: the next
      // sync then captures and publishes afresh instead of skipping it.
      await stopPublishingNow()
      // Phones needn't wait for direct streaming meanwhile.
      if (stillWantsPublishing(target)) streams.captureWorks(false)
      attemptFailed(cause, target)
    }
  }

  // Trouble with the camera never costs the sound: the microphone comes first,
  // and each is opened, sent, closed and tried again by itself.
  const publishTo = async (target: Room): Promise<void> => {
    const { Track, TrackEvent } = await liveKit()
    const send = async (kind: CaptureKind): Promise<void> => {
      if (kind === 'video' ? videoTrack : audioTrack) return
      const ready = kind === 'video' ? proven : null
      if (!ready && !await mayOpen(kind)) throw new Error(WAITING_FOR_PERMISSION)
      if (!stillWantsPublishing(target)) return
      await readySession()
      if (!stillWantsPublishing(target)) return
      const created = ready ?? await openDevice(kind)
      created.on(TrackEvent.Ended, () => restartEnded(created))
      created.on(TrackEvent.Restarted, () => reopened(created))
      if (kind === 'video') videoTrack = created as LocalVideoTrack
      else audioTrack = created as LocalAudioTrack
      if (!stillWantsPublishing(target)) return
      publishedTo = target
      // No Opus DTX: it swaps whatever its voice detector calls silence for
      // comfort noise, and quiet stirring in a dark nursery is exactly that.
      await target.localParticipant.publishTrack(created, kind === 'video'
        ? { source: Track.Source.Camera, simulcast: true }
        : { source: Track.Source.Microphone, dtx: false })
      if (kind === 'audio' && standIn) await muffleLiveKit().catch(() => undefined)
    }
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    // Without the microphone nothing is monitored: syncPublishingNow says so.
    await send('audio')
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    if (state.value === 'error') clearError()
    streams.captureWorks(true)
    if (turning && !proven) return
    try {
      await send('video')
    } catch (cause) {
      await stopPublishingNow(false, 'video')
      if (!stillWantsPublishing(target)) return stopPublishingNow()
      return cameraFailed(cause, target)
    }
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    publishing.value = true
    attemptSucceeded()
    void devices.refresh()
  }

  // The system ended a live capture (an iOS media-services reset, the camera
  // or mic taken by another app): republish fresh tracks.
  const restartEnded = (ended: LocalVideoTrack | LocalAudioTrack): void => {
    void serial(async () => {
      if (ended !== videoTrack && ended !== audioTrack) return
      // Until it runs again, even if the parent leaves first.
      const kind = ended === videoTrack ? 'video' : 'audio'
      failures.add(kind)
      await stopPublishingNow(false, kind)
      await syncPublishingNow()
    }).catch(cause => {
      error.value = cause instanceof Error ? cause.message : 'Camera or microphone could not restart'
    })
  }

  // The same camera and microphone for a phone on the home Wi-Fi, opened the
  // same way and under the same permission rules. If the microphone won't open,
  // that phone goes to LiveKit, and publishTo above says why and tries again.
  const wantsDirect = (): boolean => !disposed && settings.value.monitorEnabled
  const openForDirect = async (kind: CaptureKind, gone: () => void): Promise<Copy> => {
    if (!await mayOpen(kind)) throw new Error(WAITING_FOR_PERMISSION)
    if (!wantsDirect()) throw new Error('Monitoring is off')
    onlyForNotices.delete(kind)
    const copy = await owner.borrow(kind, gone)
    if (wantsDirect()) return copy
    copy.giveBack()
    throw new Error('Monitoring is off')
  }

  const stopPublishing = (): Promise<void> => serial(stopPublishingNow)
  const syncPublishing = (): Promise<void> => serial(syncPublishingNow)

  const updateViewers = (): void => {
    // An iOS parent joins twice (native audio + web video); count devices.
    viewerCount.value = room ? uniqueDeviceCount(room.remoteParticipants.keys()) : 0
    void syncPublishing().then(() => {
      // Failures say so themselves (attemptFailed). With nobody watching there
      // is no attempt left to have failed; `failed` keeps what is known.
      if (viewerCount.value === 0) clearError()
    }).catch(cause => {
      error.value = cause instanceof Error ? cause.message : 'Camera or microphone could not start'
      state.value = 'error'
    })
  }

  const scheduleReconnect = (): void => {
    if (disposed || !settings.value.monitorEnabled || reconnectTimer) return
    state.value = navigator.onLine ? 'reconnecting' : 'offline'
    const delay = Math.min(30_000, 1_000 * 2 ** reconnectAttempt++)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void connect()
    }, delay)
  }

  const disconnect = async (): Promise<void> => {
    // Any connect still in flight is now stale and stops at its next step.
    connectAttempt++
    void endTurn(false)
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
    // Leave the room at once, so nothing more can be published to it. If
    // monitoring is switched back on, that connect opens a new room.
    const closing = room
    room = null
    viewerCount.value = 0
    state.value = 'disabled'
    closing?.disconnect()
    forgetRequests()
    rest.stop()
    leaveHome()
    streams.stop()
    talk.off()
    endNotices()
    // Whoever still has a copy, or is about to get one.
    owner.closeAll()
    released()
    // Stopping the tracks waits its turn behind any publish in progress (a
    // camera prompt, say); that publish sees it is no longer wanted and stops
    // what it opened.
    await stopPublishing()
  }

  const connect = async (): Promise<void> => {
    const attempt = ++connectAttempt
    // Re-checked after every await: the monitor can be switched off, or the
    // page left, while a token, the SDK or the room connection is on its way.
    const current = (): boolean => attempt === connectAttempt && !disposed && settings.value.monitorEnabled
    await credentials.load()
    const credential = credentials.credential.value
    awaitingSetUp = current() && !credential
    if (!current() || !credential || credential.role !== 'monitor') return
    startsOver = false
    if (room) {
      // A reconnect replaces the room: its tracks stop with it.
      const previous = room
      room = null
      viewerCount.value = 0
      void stopPublishing()
      previous.disconnect()
    }
    rest.joining()
    // Coming back when called takes a moment. This screen is a night light, so
    // it says something only if that takes long, or fails.
    if (state.value === 'asleep') setTimeout(() => { if (state.value === 'asleep' && current() && !homeOnly) state.value = 'connecting' }, SLOW_RETURN_MS)
    else if (!homeOnly) state.value = 'connecting'
    error.value = null
    let nextRoom: Room | null = null
    // Leaves without a trace: closes the room this attempt opened, if it is
    // not already gone.
    const abandon = (): void => {
      nextRoom?.disconnect()
      if (nextRoom && room === nextRoom) {
        room = null
        viewerCount.value = 0
        void stopPublishing()
      }
    }
    try {
      const { DisconnectReason, Room, RoomEvent } = await liveKit()
      if (!current()) return abandon()
      const asking = new AbortController()
      const answered = choices.begin()
      const media = await inLimit(getMediaToken(credential, 'video', undefined, asking.signal), TOKEN_LIMIT_MS, () => asking.abort())
      if (!current()) return abandon()
      if (media.homeOnly) {
        const line = { direct: true, ...(media.sharper && { sharper: true }) }
        homeOnly = shared = true
        rest.stop()
        reconnectAttempt = 0
        talk.permit(media.talk === true)
        endNotices()
        identity.heard(media.nursery)
        if (!canStreamDirectly()) {
          leaveHome()
          error.value = 'This browser can’t send to phones on the home Wi-Fi. Update it, or use another one.'
          state.value = 'error'
          return
        }
        waitsForPhone = media.waitsForPhone === true
        if (waitsForPhone) {
          home.stop()
          streams.stop()
          state.value = 'asleep'
          return
        }
        streams.start(credential, media.nursery.id, line)
        home.start()
        return
      }
      leaveHome()
      const direct = media.direct === true
      shared = direct || Boolean(media.nursery && hasAlerts(media))
      const idle = media.idle === true
      talk.permit(media.talk === true)
      if ((direct || idle) && media.nursery) streams.start(credential, media.nursery.id, { direct, idle, ...(media.sharper && { sharper: true }) })
      else streams.stop()
      // Its setup may have been cleared while our server answered. Before what
      // follows: trouble that only alerts had is over with them.
      answered(media.nursery ? media : {})
      if (!shared || !media.nursery) {
        // Switched off for this family: LiveKit opens its own from here on, and what
        // `owner` found out is kept here.
        if (silenced.has('audio')) soundless.value = true
        if (silenced.has('video')) failures.add('video')
        silenced.clear()
        owner.closeAll()
      }
      if (media.nursery) identity.heard(media.nursery)
      const opened = new Room({ adaptiveStream: true, dynacast: true })
      nextRoom = opened
      room = opened
      // Events from a room that has been replaced or closed are ignored: the
      // room in use owns the state, the viewer count and the tracks.
      const own = <A extends unknown[]>(handler: (...args: A) => void) => (...args: A): void => {
        if (room === opened) handler(...args)
      }
      opened.on(RoomEvent.ParticipantConnected, own(() => { updateViewers(); streams.online() }))
      opened.on(RoomEvent.ParticipantDisconnected, own((_phone, reason) => {
        if (reason !== DisconnectReason.CLIENT_INITIATED) rest.unseen()
        updateViewers()
      }))
      opened.on(RoomEvent.RoomMetadataChanged, own((metadata: string) => {
        const news = parseNurseryNews(metadata)
        if (!news) return
        identity.announced(news)
        choices.news(news.notices)
      }))
      opened.on(RoomEvent.DataReceived, own((payload, phone, _kind, topic) => {
        // Our server put the device's ID in the token, so nobody can send as another.
        const identity = phone?.identity
        if (topic !== CONTROL_TOPIC || !identity) return
        heardPhone({
          id: identity,
          device: deviceIdFromIdentity(identity),
          say: message => {
            if (room !== opened || !opened.remoteParticipants.has(identity)) return false
            void opened.localParticipant.publishData(encodeControl(message), { reliable: true, topic: CONTROL_TOPIC, destinationIdentities: [identity] }).catch(() => undefined)
            return true
          }
        }, decodeControl(payload))
      }))
      opened.on(RoomEvent.Reconnecting, own(() => { state.value = 'reconnecting'; rest.unseen(); recheckAccess() }))
      // From the moment LiveKit starts sending the tracks again it waits for the
      // camera and microphone without a limit, and says nothing meanwhile.
      let resending: ReturnType<typeof setTimeout> | undefined
      let resent: (() => void) | undefined
      opened.on(RoomEvent.LocalTrackUnpublished, own(() => {
        if (opened.state !== 'reconnecting') return
        resending ??= setTimeout(own(() => { resent?.(); void connect() }), OPEN_LIMIT_MS)
        // Shared copies are sent again as they are; nothing is opened.
        if (!shared) resent ??= waiting(null)
      }))
      opened.on(RoomEvent.ConnectionStateChanged, connection => {
        if (connection === 'reconnecting') return
        clearTimeout(resending)
        resending = undefined
        resent?.()
        resent = undefined
      })
      opened.on(RoomEvent.Reconnected, own(() => { state.value = 'connected'; reconnectAttempt = 0; updateViewers(); streams.online(); talk.joined() }))
      opened.on(RoomEvent.Disconnected, own(reason => {
        room = null
        viewerCount.value = 0
        void stopPublishing()
        recheckAccess()
        if (reason !== DisconnectReason.CLIENT_INITIATED) scheduleReconnect()
      }))
      talk.follow(opened, RoomEvent)
      // LiveKit prepares a peer connection before it reaches the server, and
      // leaves it open if it never does. Each retry would add one.
      const { engine } = opened
      const entering = opened.connect(media.wsUrl, media.token, { autoSubscribe: false })
      // Only an iPad that is called back to LiveKit depends on it.
      await (idle ? inLimit(entering, ROOM_LIMIT_MS, () => {
        // It could still get in by itself, next to the room that replaces it.
        if (room === opened) room = null
        opened.disconnect()
      }) : entering).catch(cause => {
        void engine?.pcManager?.close().catch(() => undefined)
        throw cause
      })
      if (!current()) return abandon()
      reconnectAttempt = 0
      state.value = 'connected'
      // Something may have changed since our server answered, before this iPad was there to hear it.
      choices.news(parseNurseryNews(opened.metadata)?.notices)
      streams.arrived()
      streams.online()
      talk.joined()
      updateViewers()
      rest.joined(idle)
    } catch (cause) {
      // Overtaken while failing: the newer attempt (or the switch-off) owns
      // the state now, so neither report this failure nor retry it.
      if (!current()) return abandon()
      error.value = cause instanceof Error ? cause.message : 'Monitor could not connect'
      // A revoked or unknown device will never succeed; stop retrying.
      if (cause instanceof MonitorApiError && (cause.status === 401 || cause.status === 403)) {
        rest.stop()
        leaveHome()
        streams.stop()
        talk.off()
        endNotices()
        error.value = 'This device no longer has access to the monitor'
        state.value = 'error'
        return
      }
      // It was only asked whether anything had changed. Phones go on finding this iPad meanwhile.
      if (homeOnly && streams.lineOpen()) {
        error.value = null
        return
      }
      scheduleReconnect()
    }
  }

  // At once: the microphone may be on for the family this iPad was in. Set up no longer, nobody may be told of this room.
  watch(() => {
    const { role, householdId, monitorId } = credentials.credential.value ?? {}
    return role === 'monitor' && `${householdId}/${monitorId}`
  }, (_, previous) => { if (previous) endNotices() }, { flush: 'sync' })
  // Joining another family (useNurserySetUp.ts) keeps this device's ID but gives
  // it another room. Move there now rather than trusting the server to close
  // the old one, or parents would pick a room its camera never entered.
  watch(() => {
    const { deviceId, householdId, monitorId } = credentials.credential.value ?? {}
    return { deviceId, place: `${householdId}/${monitorId}` }
  }, (next, previous) => {
    if (!next.deviceId) return
    if (awaitingSetUp) {
      if (settings.value.monitorEnabled) void connect()
      return
    }
    if (next.deviceId !== previous.deviceId || next.place === previous.place) return
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
    reconnectAttempt = 0
    if (settings.value.monitorEnabled) void connect()
  })

  // No page on this device may ring while it is a nursery (useRoomAlarm.ts).
  let letGo: (() => void) | null = null
  watch(() => credentials.credential.value?.role === 'monitor', nursery => {
    letGo?.()
    letGo = nursery ? holdNursery() : null
    // The iPhone app rings by itself, and has to know at once.
    void useLostSoundRing().recheck().catch(() => undefined)
  }, { immediate: true })
  onBeforeUnmount(() => letGo?.())

  const flipCamera = async (): Promise<void> => {
    cameraFacing.value = (turned.value ?? cameraFacing.value) === 'user' ? 'environment' : 'user'
    turned.value = null
    devices.selectCamera(null)
    if (turn) await endTurn(true)
    await serial(async () => {
      if (previewElement) await previewCameraNow(previewElement)
      // Direct phones are sent the new one too.
      owner.renew('video')
      // While LiveKit reconnects no parent is listed, but it would send the old camera.
      if (viewerCount.value > 0 || videoTrack) {
        await stopPublishingNow(false, 'video')
        await syncPublishingNow()
      }
    })
  }

  /** Somebody at this iPad needs the camera, or `chosen`: picked another. They go first. Resolves once it is free. */
  const endTurn = (chosen: boolean): Promise<unknown> | null => {
    if (!turn) return null
    turn.over = true
    turn.chosen ||= chosen
    return turn.done
  }

  /** Opens the camera that counts now for everyone who is sent it. Null unless it gives a picture. */
  const openProven = async (to: Facing | null): Promise<LocalVideoTrack | null> => {
    let track: LocalVideoTrack | null = null
    onlyForNotices.delete('video')
    try {
      if (shared) {
        owner.renew('video')
        track = await borrowForLiveKit(owner, 'video', () => { if (track) restartEnded(track) }) as LocalVideoTrack
      } else track = await openFresh('video', tryCapture) as LocalVideoTrack
      const source = track.mediaStreamTrack
      if ((to === null || facingOf(source) === to) && await givesPicture(source)) return track
    } catch {
      // Recorded already, as for any other request.
    }
    letGoOf(track)
    return null
  }
  const letGoOf = (track: LocalVideoTrack | null): void => {
    track?.stop()
    released()
  }

  /**
   * The front or the back camera, for a phone. An iPad can't open the second one
   * beside the first, so the picture stops for a moment. The new one has to prove
   * itself, or the one before comes back. The sound goes on throughout: nothing
   * slow happens in the queue, which the microphone needs too.
   */
  const turnCamera = (to: Facing): Promise<Refusal | null> => {
    const before = turn
    const mine = { over: false, chosen: false, done: Promise.resolve() as Promise<unknown> }
    const run = async (): Promise<Refusal | null> => {
      let late = false
      let limit: ReturnType<typeof setTimeout> | undefined
      const timeUp = new Promise<null>(resolve => { limit = setTimeout(() => { late = true; resolve(null) }, TURN_LIMIT_MS) })
      const inTurn = <T>(step: Promise<T>): Promise<T | null> => Promise.race([step, timeUp])
      const on = (): boolean => wantsDirect() && !previewElement
      const can = (): boolean => on() && facing.value !== null && (shared ? room?.state !== 'reconnecting' : videoTrack !== null && room?.state === 'connected')

      /** True once it gives a picture, and is sent. */
      const show = async (facing: Facing | null): Promise<boolean> => {
        const track = await inTurn(openProven(facing).then(opened => {
          if (late) letGoOf(opened)
          return late ? null : opened
        }))
        if (!track) return false
        if (!mine.over && on()) await inTurn(serial(async () => {
          if (late || mine.over) return
          proven = track
          await syncPublishingNow().finally(() => { proven = null })
        }))
        if (videoTrack === track) return true
        // Phones at home have copies of their own.
        letGoOf(track)
        return !late && !mine.over && on() && !(viewerCount.value > 0 && room?.state === 'connected')
      }

      try {
        // Whatever is under way with the camera ends first.
        await inTurn(Promise.all([before?.done, queue]))
        if (late || !can()) return 'not-now'
        if (facing.value === to) return null
        // Nobody is there to answer a question on its screen.
        if (!await canOpenQuietly('video')) return 'tap'
        if (mine.over || late || !can()) return 'not-now'

        const last = turned.value
        let shown = false
        turning = true
        chosenThen = devices.chosenCamera.value
        turned.value = to
        try {
          await inTurn(serial(async () => { if (!late) await stopPublishingNow(false, 'video') }))
          shown = !late && await show(to)
          if (shown) return null
          // Not over a camera that somebody chose here meanwhile.
          if (!mine.chosen) turned.value = last
          for (const wait of [0, 1_000, 3_000]) {
            await inTurn(new Promise(resolve => setTimeout(resolve, wait)))
            if (late || mine.over || !on()) break
            shown = await show(null)
            if (shown) break
          }
          return mine.chosen ? 'changed' : 'failed'
        } finally {
          turning = false
          facing.value = facesNow
          // Alerts go on with this one once nobody watches: the other view is no movement.
          notices.lookAfresh()
          // If none of them works, it is tried again as after any other failure. And a phone that
          // joined LiveKit meanwhile was sent only the sound.
          if ((!shown || (viewerCount.value > 0 && !videoTrack)) && !mine.chosen && on()) void syncPublishing().catch(() => undefined)
        }
      } finally {
        clearTimeout(limit)
      }
    }
    const answer = run()
    turn = mine
    mine.done = answer.catch(() => undefined).finally(() => { if (turn === mine) turn = null })
    return answer
  }

  const previewCameraNow = async (element: HTMLVideoElement): Promise<void> => {
    try {
      const { createLocalVideoTrack, VideoPresets } = await liveKit()
      await stopCameraPreviewNow(false)
      // This one is opened beside the shared camera, so nothing else may keep that on.
      previewElement = element
      notices.look()
      await borrowing?.catch(() => undefined)
      await setAudioMode('nursery')
      previewTrack = await openPreview(() => withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack))
      previewTrack.attach(element)

      // Confirm microphone permission during setup as well, then release it.
      if (!audioTrack) (await openDevice('audio')).stop()
      captured()
      await devices.refresh()
      error.value = null
    } catch (cause) {
      await stopCameraPreviewNow()
      error.value = cause instanceof Error ? cause.message : 'Camera or microphone permission was denied'
    }
  }

  const stopCameraPreviewNow = async (releaseSession = true): Promise<void> => {
    const previewed = previewTrack
    previewTrack?.detach()
    previewTrack?.stop()
    previewTrack = null
    previewElement = null
    if (previewed) released()
    notices.look()
    if (releaseSession && !videoTrack && !audioTrack && !owner.inUse()) await setAudioMode('light')
  }

  /** Somebody here wants to know whether it works. With nobody watching, nothing is sent to tell by. */
  const tryOut = async (kind: CaptureKind, track: Track): Promise<void> => {
    try {
      const doubted = silenced.has(kind) || (kind === 'audio' && soundless.value)
      if (!doubted) return
      const works = shared ? await owner.gives(kind)
        : !track.mediaStreamTrack.muted && !(kind === 'audio' && await isSilent(track.mediaStreamTrack))
      if (!works) return
      if (kind === 'audio') soundless.value = false
    } finally {
      track.stop()
    }
  }

  // Opens both for a moment while someone is here to tap Allow, then closes
  // them. If a parent is already waiting, it starts the picture instead. Someone
  // slow to answer the first question still gets the second: `repeats` is one
  // late answer for each. A device that is always this slow isn't tried forever.
  const checkBoth = (repeats: number): Promise<void> => serial(async () => {
    const wanted = (): boolean => !disposed && settings.value.monitorEnabled
    if (!wanted() || (videoTrack && audioTrack)) return
    const answered = (): void => { if (repeats > 0) void checkBoth(repeats - 1) }
    try {
      if (!audioTrack) {
        await setAudioMode('nursery')
        await tryOut('audio', await openDevice('audio', answered))
      }
      if (!wanted()) return released()
      if (!videoTrack && !previewTrack && !turning) await tryOut('video', await openDevice('video', answered))
      captured()
      released()
      clearError()
      await devices.refresh()
    } catch (cause) {
      released()
      error.value = cause instanceof Error ? cause.message : 'Camera or microphone permission was denied'
    }
    await syncPublishingNow()
  }).catch(cause => { error.value = cause instanceof Error ? cause.message : 'Camera or microphone could not start' })
  const allowCapture = (): Promise<void> => {
    owner.askAgain()
    // Somebody is here to answer now.
    forgetRequests()
    // checkBoth() leaves alone what seems to be running.
    // Whoever is slow to answer the question gets it reopened then.
    const reopen = (answered?: () => void): void => { void serial(() => reopenDead(answered)).catch(() => undefined) }
    reopen(() => reopen())
    return checkBoth(2)
  }

  const previewCamera = async (element: HTMLVideoElement): Promise<void> => {
    if (turn) await endTurn(false)
    await serial(() => previewCameraNow(element))
  }
  const stopCameraPreview = (): Promise<void> => serial(stopCameraPreviewNow)

  // Switch the live (and preview) tracks in place when a different camera or
  // microphone is chosen, or a virtual default is replaced by a real camera.
  // Nothing is sent while a live one restarts, and one that can't is gone: its
  // old capture has already been stopped. The other keeps running.
  // A shared one can't restart in place, which would open a device its owner
  // doesn't know about: it is closed for everyone, and each sender opens the
  // new one.
  const restartLive = async (kind: CaptureKind, live: LocalVideoTrack | LocalAudioTrack | null, restart: () => Promise<unknown>): Promise<void> => {
    if (live && live !== videoTrack && live !== audioTrack) return
    if (shared || owner.inUse(kind)) {
      owner.renew(kind)
      if (live) await stopPublishingNow(false, kind)
    } else if (live) {
      publishing.value = false
      try {
        await reopenDevice(kind, live, restart)
      } catch (cause) {
        const from = publishedTo ?? room
        if (live === videoTrack) videoTrack = null
        else audioTrack = null
        live.stop()
        released()
        if (from) await unpublish(from, [live])
        if (viewerCount.value === 0) throw cause
        // Like any other failure: the other device goes on, and this one is tried again.
        if (kind === 'video' && audioTrack) cameraFailed(cause)
        else attemptFailed(cause)
        return
      }
    }
    // Marks it as streaming again, or opens what an earlier failure closed.
    if (viewerCount.value > 0) await syncPublishingNow()
  }
  const switched = (kind: string, change: () => Promise<void>): void => {
    void serial(change).catch(cause => { error.value = cause instanceof Error ? cause.message : `Could not switch ${kind}` })
  }
  watch(devices.cameraId, async () => {
    // Nobody chose: the list of cameras was only read now, and what a phone turned to stays.
    if ((turn || turned.value) && devices.chosenCamera.value === chosenThen) return
    turned.value = null
    if (turn) await endTurn(true)
    const live = videoTrack
    const preview = previewTrack
    switched('camera', async () => {
      const { VideoPresets } = await liveKit()
      const restart = async (track: LocalVideoTrack): Promise<void> => {
        await withFrameRateFallback(VideoPresets.h720.resolution, options => track.restartTrack(options))
        noteFacing(track.mediaStreamTrack)
      }
      // The live one last: whether that works is what counts.
      if (preview && preview === previewTrack) {
        await reopenDevice('video', preview, () => restart(preview)).catch(cause => { if (!live) throw cause })
      }
      await restartLive('video', live, () => restart(live!))
    })
  })
  watch(devices.microphoneId, () => {
    const live = audioTrack
    switched('microphone', () => restartLive('audio', live, () => live!.restartTrack(audioOptions())))
  })

  watch(() => settings.value.monitorEnabled, enabled => {
    if (enabled) void connect()
    else void disconnect()
  }, { immediate: true })

  // Permission lapses while nobody watches (utils/capturePermission.ts), and
  // can be taken away in Settings.
  const onVisibilityChange = (): void => {
    captureWaitInterrupted()
    onVisible()
    notices.look()
  }
  const onVisible = (): void => {
    if (document.visibilityState === 'visible' && settings.value.monitorEnabled) void checkCapture()
  }
  watch(capture, () => notices.look())
  void checkCapture()
  const recheckTimer = setInterval(onVisible, RECHECK_MS)
  document.addEventListener('visibilitychange', onVisibilityChange)

  onBeforeUnmount(() => {
    disposed = true
    document.removeEventListener('visibilitychange', onVisibilityChange)
    if (waitingTimer) clearInterval(waitingTimer)
    clearInterval(recheckTimer)
    if (nextLook) clearTimeout(nextLook)
    if (captureTimer) clearTimeout(captureTimer)
    void stopCameraPreview()
    void disconnect()
  })

  return {
    state: readonly(state),
    viewerCount: watching,
    error: readonly(error),
    cameraFacing: computed(() => turned.value ?? cameraFacing.value),
    /** For phones: which one is on, if it says so, and whether there is another. */
    camera: computed(() => ({ facing: facing.value, can: facing.value !== null && (devices.cameras.value.length || cameraCount.value) > 1 })),
    lookForCameras,
    turnCamera,
    publishing: sending,
    /** Phones are watching over the home Wi-Fi, which needs no internet. */
    direct: computed(() => streams.phones.value.length > 0),
    /** At least one of them is connected and sent the microphone. */
    directSound: streams.sound,
    capture: readonly(capture),
    /** What is known while `capture` is 'unsure'. */
    captureCheck: computed(() => capture.value === 'unsure' ? lastCheck.value : null),
    /** Looks at the permission now. Never prompts. */
    checkCapture,
    asking,
    failed,
    cameraOnly,
    cameraRefused,
    allowCapture,
    /** What phones want to be told of here, and what is on for it. */
    noticesHere: notices.here,
    /** The button that turns that off here, for every phone, and on again. */
    noticeSwitch: notices.switchHere,
    noticeSwitchForgotten: notices.offForgotten,
    turnNotices: notices.turnHere,
    /** This iPad's own sound started, stopped or changed. */
    ownSoundChanged: notices.relearn,
    ownLightChanged: notices.lookAfresh,
    /** What phones ask to change here goes to this one listener. */
    listenToPhones: (heard: typeof heardPhone): void => { heardPhone = heard },
    connect,
    disconnect,
    flipCamera,
    previewCamera,
    stopCameraPreview
  }
}

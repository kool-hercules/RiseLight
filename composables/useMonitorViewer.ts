import { computed, onBeforeUnmount, readonly, ref, watch } from 'vue'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
import type { PluginListenerHandle } from '@capacitor/core'
import { NURSERY_NOT_FOUND, type MonitorConnectionState } from '../types/monitor'
import type { DeviceCredential, MediaAnswer, MediaTokenResponse } from '../types/monitor'
import { getMediaToken, monitorApiBase, MonitorApiError } from '../utils/monitorApi'
import { MonitorAudio, usesNativeMonitorAudio, type NativeMonitorAudioStatus } from '../utils/nativeMonitorAudio'
import type { CaptureReport } from '../utils/nurseryStatus'
import { getBrowserStorage } from '../utils/safeStorage'
import { holdListenContext, listenContextPlays, listenHold, lookAtListenContext, quietListenContext, releaseListenContext, resumeListenContext } from '../utils/listenContext'
import { CLEARLY_LOUD, createDeafWatch, type Output } from '../utils/deafSound'
import { createSoundHold } from '../utils/soundHold'
import type { RoomTalks } from '../utils/roomStatus'
import { createTalkCover } from '../utils/talk/talkCover'
import { createLiveKitSource, type RoomSource, type RoomSourceEvents, type RoomTrack } from '../utils/roomSource'
import type { PhoneSays } from '../utils/roomControl/messages'
import { HomeOnlyError, type OutOfReach } from '../utils/direct/homeOnly'
import { directRemembered, openHomeRoom, rememberDirect } from '../utils/direct/homeRoom'
import { showsDetail } from '../utils/direct/shownSize'
import { closePictureWindow, isPictureInWindow, isPictureLeft, isPictureOnPage, isPictureSeen, onPictureSeen } from '../utils/pictureWindow'
import { leavingFamily } from '../utils/leavingFamily'
import { mutedRooms, setRoomMuted } from '../utils/mutedRooms'
import { MICROPHONE_FLOOR, roomPeak, type SoundReceived } from '../utils/soundEvidence'
import {
  createListenGraph,
  nativeBoostGain,
  readListenBoost,
  roomBoost,
  type ListenBoost,
  type ListenGraph
} from '../utils/listenBoost'
import { useLostSoundRing } from './useLostSoundRing'
import { useLoudAlerts } from './useLoudAlerts'
import { useMonitorCredential } from './useMonitorCredential'
import { leaveNotices, noteNoticesOffered, stayInNotices } from './useNoticeSettings'
import { clearDeliveredAlerts } from '../utils/pushAddress'
import { usePictureWatch } from './usePictureWatch'
import { CONFIRM_REFUSAL_MS, readNurseryChoice, readRemovedNursery, useNurseries, writeNurseryChoice, writeRemovedNursery, type NurseryChoice } from './useNurseries'

const ACCESS_REMOVED = 'This device no longer has access to the monitor'
const TOO_OLD = 'This browser can’t watch on the home Wi-Fi. Update it, or use another one.'

export const BACKGROUND_SOUND_STORAGE_KEY = 'riselight-monitor-background-sound'

// Per device, on by default. Storage can throw (private mode): then the choice
// just lasts until reload.
const readBackgroundSound = (): boolean => {
  try {
    return getBrowserStorage()?.getItem(BACKGROUND_SOUND_STORAGE_KEY) !== '0'
  } catch {
    return true
  }
}

const writeBackgroundSound = (enabled: boolean): void => {
  try {
    getBrowserStorage()?.setItem(BACKGROUND_SOUND_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    // Private mode or a full quota.
  }
}

// Devices the server refused while this app is open, shared by every viewer
// instance so leaving and reopening the monitor cannot restart them. Pairing
// again issues a new device ID, which is not in here.
const refusedDeviceIds = new Set<string>()

/** Tests start each case with no refused devices through this seam. */
export const forgetRefusedDevicesForTests = (): void => refusedDeviceIds.clear()

/** Between two looks at whether frames arrive for a picture that shows nothing. */
const BLANK_LOOK_MS = 1_000

const OWN_TALK_ENDS_MS = 3_000

/** What one look at the level covers: a little more than the time between two. */
const LEVEL_MS = 200
/** The picture's connection ends once nobody has been able to see it for this long. */
const LEFT_MS = 10_000

/** Three of the nursery's repeats (WAITING_MS). */
const CAPTURE_REPORT_LASTS_MS = 10_000

export interface MonitorViewerOptions {
  /**
   * Watch this one room, next to another viewer that watches another. It never
   * changes which room the phone opens when watching just one.
   */
  nursery?: NurseryChoice
  /** See LiveKitOptions. */
  pixelDensity?: number
}

export const useMonitorViewer = ({ nursery: fixed, pixelDensity }: MonitorViewerOptions = {}) => {
  const credentials = useMonitorCredential()
  const nurseries = useNurseries()
  const state = ref<MonitorConnectionState>('disabled')
  const connectionError = ref<string | null>(null)
  const muted = ref(false)
  /** The parent talks to this room just now: its sound is off meanwhile, which isn't their choice to mute it. */
  let hushed = false
  const quiet = (): boolean => muted.value || hushed
  const cover = createTalkCover()
  /** Somebody talks to the room, as its iPad says. */
  const talks = ref<RoomTalks | null>(null)
  let hushedAt = -Infinity
  const audioBlocked = ref(false)
  const videoAvailable = ref(false)
  /** There is a sound track; useRoomWatch says whether anything arrives on it. */
  const soundAvailable = ref(false)
  // iOS: audio plays natively (keeps going locked); this view only shows video.
  const nativeAudio = usesNativeMonitorAudio()
  const nativeStatus = ref<NativeMonitorAudioStatus | null>(null)
  const nativeError = ref<string | null>(null)
  /** Stays while it is tried again, until it does start. */
  const nativeCantStart = ref(false)
  // Next to another room, native keeps this one apart by its ID. On its own,
  // calls name no room, and mean everything that plays.
  const onlyThis = fixed ? { nurseryId: fixed.id } : undefined
  // iOS: keep playing with the app in the background or the phone locked.
  const backgroundSound = ref(readBackgroundSound())
  // How much louder than the nursery sends. Web: Web Audio gain + leveller +
  // limiter. iOS: native track gain with a clip guard.
  // Each room's own, or the device's until it has one.
  const listenBoost = computed<ListenBoost>(() => roomBoost(nurseryId.value))
  // The room this viewer is for: `target` is what the parent chose (null: the
  // device's home nursery) and `live` is the room the server says the current
  // connection opened. Labels go by `live`, so they can't name a room that
  // isn't the one playing.
  const target = ref<NurseryChoice | null>(fixed ? { id: fixed.id, displayName: fixed.displayName } : null)
  const live = ref<NurseryChoice | null>(null)
  const nurseryCount = ref(1)
  // The server refused the room itself (removed, or no longer shared with
  // this parent) while the device is still in the family.
  const nurseryUnavailable = ref(false)
  // The room was removed from the family. Nothing plays, and nothing else is
  // opened, until the parent picks another room.
  const removedNursery = ref<{ name: string | null } | null>(null)
  // Why there is no picture or sound, when the nursery device says so. It
  // repeats this while it lasts, so silence means it is over. Nurseries from
  // before this say nothing.
  const nurseryCapture = ref<CaptureReport | null>(null)
  let captureTimer: ReturnType<typeof setTimeout> | null = null
  const heardCapture = (report: CaptureReport | null): void => {
    if (captureTimer) clearTimeout(captureTimer)
    nurseryCapture.value = report === 'ready' ? null : report
    captureTimer = nurseryCapture.value ? setTimeout(() => heardCapture(null), CAPTURE_REPORT_LASTS_MS) : null
  }
  let nativeListener: Promise<PluginListenerHandle> | null = null
  // Started once per visit; after that the video connection's own retries leave
  // it alone. If it stops, or fails to start, `restartNativeAudio` sees to it.
  let nativeStarted = false
  /** Since this start it has answered. Before that, it may still repeat what became of the one before. */
  let nativeAnswered = false
  // Set by a switch: whether the next native start begins muted. Unmuting before
  // that start would let the old room be heard for a moment.
  let nativeMuted: boolean | null = null
  // Set by readmit: native has refused this device before, too.
  let nativeReadmit = false
  // Bumped by every native start and stop, so a start still waiting on the
  // Background sound call never lands after a stop (leaving, unmount).
  let nativeAttempt = 0
  // Bumped by every connect, disconnect and revocation, so a request still in
  // flight from an earlier attempt can never overwrite a later state.
  let connectAttempt = 0
  let source: RoomSource | null = null
  /** The source streams over the home Wi-Fi when it can (utils/direct). */
  let atHome = false
  /** So does the sound this page plays. In the iPhone app native plays it, and sees to its alarm. */
  const homeStreaming = ref(false)
  /** This family has no LiveKit, as our server last said: this phone watches on the home Wi-Fi alone. */
  const homeOnly = ref(false)
  /** When it said so, by performance.now(). */
  let homeOnlyAt = -Infinity
  /** With `away`: why this phone can't get to the room. */
  const outOfReach = ref<OutOfReach | null>(null)
  /** Something of this room has played here since it was opened: what is missing now is lost, and never just out of reach. */
  let playedHere = false
  let videoElement: HTMLVideoElement | null = null
  let audioElement: HTMLAudioElement | null = null
  let videoTrack: RoomTrack | null = null
  let audioTrack: RoomTrack | null = null
  // Web only: the boost graph the nursery's audio plays through, when Web
  // Audio is available. Without it the <audio> element plays at volume 1.
  const listenHolder = {}
  let listenContext: AudioContext | null = null
  let listenGraph: ListenGraph | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0
  let disposed = false

  const pictureWatch = usePictureWatch(() => videoElement, () => pictureWanted())

  // WebKit's video element sometimes never shows a picture that does arrive, and
  // playing it again changes nothing. Attaching the same stream again does. Only
  // the video element is touched, which has no sound of its own.
  const blank = (): boolean => Boolean(videoElement && videoTrack && (videoElement.readyState < 2 || !videoElement.videoWidth))
  const attachPictureAgain = (): void => {
    if (!videoElement || !videoTrack) return
    closePictureWindow(videoElement)
    const stream = videoElement.srcObject
    videoElement.srcObject = null
    if (stream) videoElement.srcObject = stream
    else videoTrack.attach(videoElement)
    void videoElement.play().catch(() => undefined)
  }
  // By itself once per track, so it can never go round and round.
  let attachedAgain = false
  let blankTimer: ReturnType<typeof setTimeout> | null = null
  let blankLooks = 0
  const lookAtBlank = async (before: number | null = null): Promise<void> => {
    const mine = ++blankLooks
    if (blankTimer) clearTimeout(blankTimer)
    blankTimer = null
    const still = (): boolean => mine === blankLooks && !disposed && !attachedAgain && pictureWanted() &&
      ['missing', 'frozen'].includes(pictureWatch.picture.value) && blank()
    if (!still()) return
    const bytes = await source?.pictureBytes?.().catch(() => null) ?? null
    if (!still()) return
    if (before !== null && bytes !== null && bytes > before) {
      attachedAgain = true
      attachPictureAgain()
      return
    }
    blankTimer = setTimeout(() => { void lookAtBlank(bytes) }, BLANK_LOOK_MS)
  }
  // Also ends the looks, when it moves or is gone.
  watch(pictureWatch.picture, () => { void lookAtBlank() }, { flush: 'sync' })
  // Over another app nothing would say that it is an old one.
  watch(pictureWatch.picture, now => { if (now === 'frozen' || now === 'missing') closePictureWindow(videoElement) }, { flush: 'sync' })

  const attachTrack = (track: RoomTrack): void => {
    playedHere = true
    if (track.kind === 'video') {
      videoTrack = track
      attachedAgain = false
      videoAvailable.value = true
      if (videoElement) videoTrack.attach(videoElement)
      pictureWatch.start()
    } else {
      audioTrack = track
      soundAvailable.value = true
      if (source?.direct?.()) {
        deafWatch.reopened()
        if (onlyLiveKit) source.leaveDirect?.()
      }
      if (audioElement) {
        audioTrack.attach(audioElement)
        connectListenGraph()
        applyElementOutput()
        void audioElement.play().catch(() => { audioBlocked.value = true })
      }
    }
  }

  // With the boost graph playing, the element must stay silent (LiveKit's
  // attach unmutes it). iOS ignores `volume`, hence both.
  const applyElementOutput = (): void => {
    if (!audioElement) return
    audioElement.muted = listenGraph ? true : quiet()
    audioElement.volume = listenGraph ? 0 : 1
  }
  // LiveKit's startAudio (on Listen, and on its own when an iOS page becomes
  // visible again) unmutes every attached element. With the graph playing
  // that would double the sound; without it, it would undo Mute. Put the
  // element back either way. Setting the same values fires no further event.
  const onElementVolumeChange = (): void => {
    applyElementOutput()
  }

  // Without the graph the element is what plays, and a call or the browser can
  // pause it: say so until it plays again, and play it again.
  const elementKeeper = createSoundHold({
    plays: () => Boolean(audioElement && !audioElement.paused),
    taken: () => false,
    ask: () => { void audioElement?.play().catch(() => undefined) },
    changed: () => checkSound()
  })
  /** Whether the graph plays the sound, for what the page says about it. */
  const throughGraph = ref(false)
  // What arrives straight from the iPad may come out of Web Audio as zeros (deafSound.ts).
  /** Web Audio gave nothing of it, so the element plays what comes straight from the iPad. */
  let elementOnly = false
  /** Only LiveKit gave real sound here, so a new connection doesn't try the rest first. */
  let onlyLiveKit = false
  const deafWatch = createDeafWatch({
    graph: () => {
      elementOnly = false
      if (audioElement) connectListenGraph()
      applyElementOutput()
    },
    element: () => {
      elementOnly = true
      disconnectListenGraph()
      deafWatch.fresh()
      applyElementOutput()
      void audioElement?.play().catch(() => undefined)
    },
    other: () => source?.leaveDirect?.() ?? false,
    stay: () => source?.stayDirect?.(),
    changed: () => checkSound()
  })
  let energyBefore: number | null = null
  /** Real sound was measured on its way to the speaker since this room was opened. */
  let playedOnce = false
  /** One look at what comes out here. */
  const noteOutput = (peak: number | null, energy: number | null, said: number | null): SoundReceived['speaker'] => {
    const grew = energy !== null && energyBefore !== null ? energy > energyBefore : null
    energyBefore = energy
    if (peak !== null && peak > MICROPHONE_FLOOR && deafWatch.hold.value && !source?.direct?.()) onlyLiveKit = true
    let output: Output | null = null
    if (listenGraph) {
      if (peak !== null && listenContextPlays()) output = peak > MICROPHONE_FLOOR ? 'sound' : 'zeros'
    } else if (elementOnly && audioElement) {
      output = audioElement.paused ? 'stopped' : grew === null ? 'unmeasured' : grew ? 'sound' : 'zeros'
    }
    if (output) deafWatch.look(output, said, quiet())
    // Silence the parent chose is no fault of this device.
    if (quiet()) return { plays: true, silent: false }
    playedOnce ||= output === 'sound'
    // Where nothing was ever measured, only what arrives can count, until this device is known to be silent.
    return { plays: output === 'sound' || (output === null && !playedOnce && !deafWatch.silent()), silent: deafWatch.silent(), zeros: output === 'zeros', loud: said !== null && said > CLEARLY_LOUD, quiet: said !== null && said > 0 && said <= CLEARLY_LOUD }
  }
  const soundHold = computed(() => nativeAudio ? null : (throughGraph.value ? listenHold.value : elementKeeper.hold.value) ?? deafWatch.hold.value)
  const elementBlocked = (paused: boolean): boolean => paused || elementKeeper.hold.value?.again === true || deafWatch.hold.value !== null
  const onElementPlayState = (event: Event): void => {
    if (listenGraph || !audioTrack) return
    audioBlocked.value = elementBlocked(event.type === 'pause')
  }

  const syncListenContextState = (): void => {
    if (!listenContext) return
    if (!listenGraph) {
      // Between two connections there is no sound to play, but a tap may already have allowed the next.
      if (!audioTrack) audioBlocked.value = !listenContextPlays()
      return
    }
    // iOS suspends or interrupts the context (a call, Siri, autoplay rules):
    // show Listen so a tap can resume it.
    // Sound that keeps stopping doesn't count as playing between two stops.
    audioBlocked.value = !listenContextPlays() || listenHold.value?.again === true || deafWatch.hold.value !== null
  }
  // Not every phone says so when it takes the sound away, or gives the page back.
  const checkSound = (): void => {
    if (nativeAudio) return
    // Whatever takes the sound can stop the picture with it.
    if (videoElement?.paused && pictureWanted()) resumePicture()
    if (!audioTrack) return
    if (listenGraph) syncListenContextState()
    else if (audioElement) {
      elementKeeper.look()
      audioBlocked.value = elementBlocked(audioElement.paused)
    }
  }

  // Routes the nursery's audio through the boost graph. The element stays
  // attached and muted: Chrome only feeds a remote WebRTC stream into Web
  // Audio while an element consumes it. Any failure leaves the element
  // playing on its own, as before.
  const connectListenGraph = (): void => {
    disconnectListenGraph()
    deafWatch.fresh()
    if (!audioTrack) return
    if (elementOnly && source?.direct?.()) return
    elementOnly = false
    try {
      listenContext = holdListenContext(listenHolder, syncListenContextState)
      if (!listenContext) return
      listenGraph = createListenGraph(
        listenContext,
        new MediaStream([audioTrack.mediaStreamTrack]),
        listenBoost.value,
        quiet()
      )
    } catch {
      listenGraph = null
      quietListenContext(listenHolder)
      return
    }
    throughGraph.value = true
    // Now as well as afterwards: until the first tap, Chrome's resume() never
    // settles, and the page would look as if the room could be heard.
    syncListenContextState()
    void listenContext.resume().catch(() => undefined).finally(syncListenContextState)
  }

  const disconnectListenGraph = (): void => {
    listenGraph?.disconnect()
    listenGraph = null
    throughGraph.value = false
  }

  const detachTrack = (track: RoomTrack): void => {
    if (track === videoTrack) closePictureWindow(videoElement)
    track.detach()
    if (track === videoTrack) {
      videoTrack = null
      videoAvailable.value = false
      pictureWatch.stop()
    }
    if (track === audioTrack) {
      audioTrack = null
      soundAvailable.value = false
      disconnectListenGraph()
      elementKeeper.stop()
    }
  }

  const stopNativeAudio = (): void => {
    nativeAttempt++
    if (nativeAudio) void MonitorAudio.stop(onlyThis).catch(() => undefined)
  }

  // A revoked or unknown device will never succeed; stop everything, no retries.
  const accessRemoved = (): void => {
    connectAttempt++
    const refused = credentials.credential.value?.deviceId
    if (refused) refusedDeviceIds.add(refused)
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    source?.leave()
    source = null
    videoAvailable.value = false
    soundAvailable.value = false
    stopNativeAudio()
    // Losing the family outweighs an earlier word about one of its rooms.
    removedNursery.value = null
    nurseryUnavailable.value = false
    connectionError.value = ACCESS_REMOVED
    state.value = 'error'
  }

  // The room this parent was watching is gone for good, on purpose: stop, say
  // so, and wait for them to choose. Not a failure, so no retries.
  const nurseryRemoved = (name: string | null): void => {
    const credential = credentials.credential.value
    removedNursery.value = { name: name ?? nurseryName.value }
    closeRoom()
    target.value = null
    nurseryUnavailable.value = true
    audioBlocked.value = false
    connectionError.value = null
    state.value = 'error'
    if (!credential) return
    if (!fixed) writeRemovedNursery(credential.deviceId, removedNursery.value.name)
    void nurseries.refresh(credential).catch(() => undefined)
  }

  // Native finds out for itself and posts the notification a locked phone needs,
  // so it is asked to look again, not told to stop. It leaves the room to ask.
  const recheckNativeAudio = (): void => {
    if (!nativeAudio || !nativeStarted) return
    try {
      void MonitorAudio.recheck(onlyThis).catch(stopNativeAudio)
    } catch {
      stopNativeAudio()
    }
  }

  const applyNativeStatus = (status: NativeMonitorAudioStatus): void => {
    useLoudAlerts().note(status)
    // Rooms next to each other are all reported to every listener.
    if (fixed ? status.nurseryId !== fixed.id : status.alongside) return
    // About the link before this one: what native remembers of it says nothing about the new one.
    if (status.accessRemoved && status.refusedDeviceId !== undefined &&
      status.refusedDeviceId !== credentials.credential.value?.deviceId) return
    nativeStatus.value = status
    // Of two rooms, the page alone decides which is heard: a report from before
    // the last tap must not undo it.
    if (!fixed) {
      muted.value = status.muted
      if (status.nurseryId) setRoomMuted(status.nurseryId, status.muted)
    }
    if (status.accessRemoved && state.value !== 'error') accessRemoved()
    // Not a late word about a room that has been switched away from.
    if (status.nurseryRemoved && !removedNursery.value && state.value !== 'disabled' &&
      (status.nurseryId ?? null) === (target.value?.id ?? live.value?.id ?? null)) {
      nurseryRemoved(status.nurseryName ?? null)
    }
    // The next connection starts it again.
    if (status.outOfReach && nativeStarted && nativeAnswered && !['disabled', 'error'].includes(state.value) &&
      (!target.value || status.nurseryId === target.value.id)) {
      nativeStarted = false
      stayOut(status.outOfReach)
    }
  }

  // Never lets a boost failure (or a plugin without the method) stop audio.
  // `room`: only that one, which an older app doesn't know: there it goes for every room.
  const sendNativeBoost = (boost: ListenBoost, room?: string | null): Promise<void> => {
    try {
      return MonitorAudio.setBoost({ gain: nativeBoostGain(boost), ...(room ? { nurseryId: room } : {}) }).catch(() => undefined)
    } catch {
      return Promise.resolve()
    }
  }

  const isRefused = (deviceId: string | undefined): boolean => Boolean(deviceId && refusedDeviceIds.has(deviceId))

  const startNativeAudio = async (credential: { deviceId: string; secret: string }): Promise<void> => {
    if (!nativeAudio || disposed || isRefused(credential.deviceId)) return
    nativeStarted = true
    nativeAnswered = false
    nativeError.value = null
    // The room chosen now. If the server says meanwhile that it was removed,
    // native must hear that about this room, not open the home nursery instead.
    const chosen = target.value?.id
    nativeListener ??= MonitorAudio.addListener('statusChange', applyNativeStatus)
    const current = ++nativeAttempt
    // The settings must be in place before audio starts, so they apply from
    // the first background transition and the first sound.
    await Promise.all([
      MonitorAudio.setBackgroundAudio({ enabled: backgroundSound.value }).catch(() => undefined),
      // First for a room that turns out to be another one than this page thinks.
      sendNativeBoost(readListenBoost()),
      ...(nurseryId.value ? [sendNativeBoost(listenBoost.value, nurseryId.value)] : []),
      useLostSoundRing().tellApp()
    ])
    // Stopped, left, unmounted, refused or re-paired while that was in flight:
    // starting now would play with nothing left to stop it.
    if (current !== nativeAttempt || disposed || isRefused(credential.deviceId) ||
      credentials.credential.value?.deviceId !== credential.deviceId) return
    try {
      const started = await MonitorAudio.start({
        apiBase: monitorApiBase(),
        deviceId: credential.deviceId,
        secret: credential.secret,
        nurseryId: chosen,
        nurseryName: alertName.value ?? undefined,
        muted: fixed ? muted.value : nativeMuted ?? undefined,
        ...(nativeReadmit ? { readmitted: true } : {}),
        ...(fixed ? { alongside: true } : {})
      })
      if (current === nativeAttempt) {
        nativeMuted = null
        nativeReadmit = false
        nativeAnswered = true
        nativeCantStart.value = started.state === 'stopped' && !started.accessRemoved && !started.nurseryRemoved
      }
      applyNativeStatus(started)
    } catch (cause) {
      // A session for the room before a switch may still be playing: silence
      // it rather than leave the wrong room's sound under this one's name.
      if (current === nativeAttempt) void MonitorAudio.stop(onlyThis).catch(() => undefined)
      // Show the failure instead of leaving the parent watching silent video.
      nativeStarted = false
      if (current === nativeAttempt) nativeCantStart.value = true
      nativeStatus.value = { state: 'stopped', muted: muted.value, nurseryPresent: false, alerting: false, accessRemoved: false }
      nativeError.value = cause instanceof Error ? cause.message : 'Nursery audio could not start'
    }
  }

  // iPhone app: sound needs no tap there, so whatever stopped it, it is started
  // again by itself while this room is watched. Not once the family has ended it:
  // the state is 'error' then, or the status says that the room was removed.
  let restartTimer: ReturnType<typeof setTimeout> | null = null
  let restarts = 0
  const restartNativeAudio = (): void => {
    const status = nativeStatus.value
    if (status?.state === 'connected') restarts = 0
    const wanted = nativeAudio && status?.state === 'stopped' && !status.accessRemoved && !status.nurseryRemoved && !disposed && !leavingFamily.value && !['disabled', 'error', 'away'].includes(state.value) && !status.outOfReach
    if (!wanted) {
      if (restartTimer) clearTimeout(restartTimer)
      restartTimer = null
      return
    }
    restartTimer ??= setTimeout(() => {
      restartTimer = null
      const credential = credentials.credential.value
      if (credential && credential.role !== 'monitor') void startNativeAudio(credential)
    }, Math.min(30_000, 1_000 * 2 ** restarts++))
  }
  watch([nativeStatus, state, leavingFamily], restartNativeAudio, { flush: 'sync' })
  /** Somebody asks for it: now, and then at short intervals again. */
  const startNativeNow = (credential: { deviceId: string; secret: string }): Promise<void> => {
    if (restartTimer) clearTimeout(restartTimer)
    restartTimer = null
    restarts = 0
    return startNativeAudio(credential)
  }

  const nurseryId = computed(() => removedNursery.value ? null : live.value?.id ?? target.value?.id ?? nurseries.list.value?.homeNurseryId ?? null)
  const listed = () => nurseries.list.value?.nurseries.find(item => item.id === nurseryId.value)
  // The list is fresher than the connection after a rename.
  const nurseryName = computed(() => removedNursery.value ? removedNursery.value.name :
    listed()?.displayName ??
    live.value?.displayName ?? target.value?.displayName ?? null)
  // Families with one nursery never see room names.
  const severalNurseries = computed(() => Math.max(nurseryCount.value, nurseries.list.value?.nurseries.length ?? 0) > 1)
  const error = computed(() => {
    if (!removedNursery.value) return connectionError.value
    const others = nurseries.list.value?.nurseries.length
    return `${removedNursery.value.name ?? 'This nursery'} was removed, so this phone is not monitoring it.${
      others ? ' Choose another room.' : others === 0 ? ' You have no nursery to watch. Ask the family for a new invitation.' : ''}`
  })
  /** The room's name for native alerts, only when there is more than one to tell apart (always, next to another). */
  const alertName = computed(() => fixed || severalNurseries.value ? nurseryName.value : null)

  // A rename, or a second nursery joining, while native audio runs.
  watch([nurseryId, alertName], ([id, name]) => {
    if (!nativeAudio || !nativeStarted || !id) return
    try {
      void MonitorAudio.setNurseryName({ nurseryId: id, name }).catch(() => undefined)
    } catch {
      // Naming an alert must never stop audio.
    }
  })

  // The family's list no longer has the room that is on: ask for it again now.
  // Closing its connection may have failed, and then nothing else would end it.
  watch(() => nurseries.list.value, list => {
    const id = live.value?.id
    if (!list || !id || !['connected', 'switching', 'reconnecting'].includes(state.value)) return
    if (!list.nurseries.some(nursery => nursery.id === id)) void connect()
  })

  // The list is asked for every minute, so it can hear before this
  // connection does that the phone's access has ended.
  watch(() => nurseries.refusal.value, refusal => {
    if (!refusal || refusal.deviceId !== credentials.credential.value?.deviceId) return
    // Two rooms are on screen instead: they see to it.
    if (nativeAudio && state.value === 'disabled') return
    // While native audio runs, it asks for itself: only it can post the
    // notification a locked phone needs. If it is refused too, it says so.
    if (nativeStarted && nativeStatus.value?.state !== 'stopped' && !isRefused(refusal.deviceId)) recheckNativeAudio()
    else accessRemoved()
  })

  // A room removed while this phone was joining it was closed too early to end
  // this connection, and the list may have been read before that. So look again
  // once connected; the watch above does the rest.
  const recheckRoom = (): void => {
    const credential = credentials.credential.value
    if (credential) void nurseries.refresh(credential).catch(() => undefined)
  }

  const scheduleRetry = (): void => {
    if (disposed || retryTimer) return
    if (isRefused(credentials.credential.value?.deviceId)) return
    state.value = navigator.onLine ? 'reconnecting' : 'offline'
    retryTimer = setTimeout(() => {
      retryTimer = null
      void connect()
    }, Math.min(30_000, 1_000 * 2 ** attempt++))
  }
  // One refusal may be a passing fault, and ending the family's access here for
  // nothing would leave a parent without sound. So it takes a second one, a
  // little later, with no other answer in between.
  let refusedOnce: { deviceId: string; waited: boolean } | null = null
  /** True if it is final. If not, it is asked again. */
  const refusedAgain = (credential: DeviceCredential, latest: boolean): boolean => {
    const { deviceId } = credential
    if (!latest) {
      // A newer attempt may be playing: the list finds out, with a second look of its own.
      void nurseries.refresh(credential).catch(() => undefined)
      return false
    }
    if (refusedOnce?.deviceId === deviceId && refusedOnce.waited) return true
    const first: { deviceId: string; waited: boolean } = { deviceId, waited: false }
    refusedOnce = first
    if (retryTimer) clearTimeout(retryTimer)
    state.value = 'reconnecting'
    retryTimer = setTimeout(() => {
      retryTimer = null
      first.waited = true
      void connect()
    }, CONFIRM_REFUSAL_MS)
    return false
  }
  // Direct is back as soon as the Wi-Fi is, so don't sit out the wait.
  const handleOnline = (): void => {
    if ((!retryTimer && state.value !== 'away') || !atHome) return
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    attempt = 0
    void connect()
  }

  // Leaves the room at once and lets go of its tracks, so nothing from it can
  // be seen or heard afterwards, whatever its connection does next.
  const closeRoom = (): void => {
    wake()
    connectAttempt++
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    const closing = source
    source = null
    closePictureWindow(videoElement)
    videoTrack?.detach()
    audioTrack?.detach()
    videoTrack = null
    pictureWatch.stop()
    audioTrack = null
    soundAvailable.value = false
    disconnectListenGraph()
    elementKeeper.stop()
    elementOnly = onlyLiveKit = playedOnce = playedHere = false
    outOfReach.value = null
    deafWatch.stop()
    // No last frame of the old room behind the new one's name.
    if (videoElement) videoElement.srcObject = null
    videoAvailable.value = false
    heardCapture(null)
    live.value = null
    closing?.leave()
  }

  const disconnect = (): void => {
    closeRoom()
    state.value = 'disabled'
    stopNativeAudio()
  }

  // Choosing a room is a tap, and Safari starts sound only during one. The
  // room's track arrives too late for that, so the context is readied now.
  const unlockSound = (): void => {
    if (nativeAudio) return
    try {
      listenContext = holdListenContext(listenHolder, syncListenContextState)
      void listenContext?.resume().catch(() => undefined)
    } catch {
      // The <audio> element plays instead, as in connectListenGraph.
    }
  }

  /**
   * Moves video and audio (native too, locked phone included) to another room.
   * The old room goes silent immediately and is never a fallback: if the new
   * one can't be reached this keeps trying it, and says so.
   */
  const switchNursery = async (next: NurseryChoice): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential || credential.role === 'monitor' || disposed) return
    // It says so, also where nothing was opened yet.
    if (isRefused(credential.deviceId)) return connect()
    const current = target.value?.id ?? live.value?.id
    writeNurseryChoice(credential.deviceId, next)
    if (current === next.id && !nurseryUnavailable.value && !['disabled', 'away'].includes(state.value)) {
      // Already on it, perhaps only as the home nursery. Now that the parent
      // chose it, native must alarm if it never sends sound.
      target.value = { id: next.id, displayName: next.displayName }
      if (nativeAudio) void startNativeAudio(credential)
      return
    }
    closeRoom()
    unlockSound()
    target.value = { id: next.id, displayName: next.displayName }
    nurseryUnavailable.value = false
    removedNursery.value = null
    connectionError.value = null
    audioBlocked.value = false
    attempt = 0
    // Mute carried over from the last room would make a crying baby look like a
    // quiet room. Only one the parent muted itself stays so, and says it.
    const quiet = mutedRooms.has(next.id)
    if (nativeAudio) {
      muted.value = quiet
      nativeMuted = quiet
    } else {
      applyMuted(quiet)
    }
    nativeStarted = false
    nativeStatus.value = null
    await connect()
  }

  /** The server lets this phone in after all: open the rooms, with nothing remembered of the refusal. */
  const readmit = async (): Promise<void> => {
    const deviceId = credentials.credential.value?.deviceId
    if (!deviceId) return
    refusedDeviceIds.delete(deviceId)
    refusedOnce = null
    nativeReadmit = true
    nativeStarted = false
    nativeStatus.value = null
    attempt = 0
    await connect()
  }

  // Forget this family so the device can pair with another. Refused device IDs
  // stay refused: a new pairing issues a new device ID.
  const leave = async (): Promise<void> => {
    const wasWatching = state.value !== 'disabled'
    leavingFamily.value = true
    disconnect()
    if (nativeAudio) await MonitorAudio.stop().catch(() => undefined)
    let moved: AlreadyInFamilyError | null = null
    // While our server still knows this phone. Whatever comes of it, the phone leaves.
    const leaving = credentials.credential.value
    const mayShowAlerts = leaving !== null && await leaveNotices(leaving)
    try {
      await credentials.clear()
      // They carry the names of its rooms. Not before: this takes away every notification, also one of lost sound.
      if (mayShowAlerts) void clearDeliveredAlerts()
    } catch (cause) {
      if (cause instanceof AlreadyInFamilyError) moved = cause
      leavingFamily.value = false
      // The secret is still stored, so this device is still in the family:
      // go back to watching (native audio included) if it was, and let the
      // caller say that leaving failed.
      if (!moved) {
        if (leaving) stayInNotices(leaving)
        nativeStarted = false
        nativeStatus.value = null
        nativeError.value = null
        if (wasWatching) void connect()
        throw cause
      }
    }
    leavingFamily.value = false
    state.value = 'disabled'
    connectionError.value = null
    videoAvailable.value = false
    soundAvailable.value = false
    audioBlocked.value = false
    muted.value = false
    nativeStatus.value = null
    nativeError.value = null
    nativeStarted = false
    attempt = 0
    nativeMuted = null
    nativeReadmit = false
    mutedRooms.clear()
    target.value = null
    nurseryCount.value = 1
    nurseryUnavailable.value = false
    removedNursery.value = null
    nurseries.forget(moved !== null)
    // Nothing was left: another tab had put this device in another family.
    if (moved) throw moved
  }

  /** What the iPad says about its light (useRoomRemote.ts). */
  let controlSays = (_message: unknown): void => undefined
  let roomMoved = (): void => undefined

  const pictureWanted = (): boolean => isPictureSeen(videoElement)
  /** The window is small, whatever size the picture has on the page, which a phone held sideways can make large. */
  const detailWanted = (): boolean => isPictureOnPage(videoElement) && showsDetail(videoElement)
  // The app's page used to stand still behind other apps, and its connections ended. After a
  // small window it runs on, and would hold or make them all night. Only the picture's: native has its own.
  const isLeft = (): boolean => nativeAudio && isPictureLeft(videoElement)
  let leftTimer: ReturnType<typeof setTimeout> | null = null
  let asleep = false
  const sleep = (): void => {
    connectAttempt++
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    const leaving = source
    source = null
    leaving?.leave()
    asleep = true
    state.value = 'reconnecting'
  }
  /** This phone never got to the room, and leaves it there until somebody asks, or it may be home. */
  const stayOut = (why: OutOfReach): void => {
    connectAttempt++
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    const leaving = source
    source = null
    leaving?.leave()
    outOfReach.value = why
    state.value = 'away'
  }
  /** True if it was asleep. */
  const wake = (): boolean => {
    if (leftTimer) clearTimeout(leftTimer)
    leftTimer = null
    const slept = asleep
    asleep = false
    return slept
  }

  const connect = async (): Promise<void> => {
    await credentials.load()
    const credential = credentials.credential.value
    if (!credential || credential.role === 'monitor' || disposed) return
    if (isRefused(credential.deviceId)) {
      if (state.value !== 'error') accessRemoved()
      return
    }
    if (!fixed) target.value ??= readNurseryChoice(credential.deviceId)
    if (!target.value) {
      const removed = removedNursery.value ?? (fixed ? null : readRemovedNursery(credential.deviceId))
      if (removed) return nurseryRemoved(removed.name)
    }
    const wanted = target.value?.id
    const current = ++connectAttempt
    const stale = (): boolean => current !== connectAttempt || disposed
    source?.leave()
    source = null
    heardCapture(null)
    state.value = 'connecting'
    outOfReach.value = null
    connectionError.value = null
    if (nativeAudio && !nativeStarted) void startNativeAudio(credential)
    if (isLeft()) return sleep()
    let next: RoomSource | null = null
    try {
      const isDirect = (media: MediaAnswer): boolean => (nativeAudio ? media.directInApp : media.direct) === true
      const askForToken = async (): Promise<MediaAnswer> => {
        const media = await (homeOnly.value ? getMediaToken(credential, 'video', wanted, undefined, true)
          : wanted ? getMediaToken(credential, 'video', wanted) : getMediaToken(credential, 'video'))
        refusedOnce = null
        if (stale()) return media
        // A server that ignores the choice (rolled back to before nurseries)
        // would hand out the home room: never show that under this one's name.
        if (wanted && media.nursery?.id !== wanted) throw new Error('Could not open that room')
        live.value = media.nursery ?? null
        nurseryCount.value = media.nurseryCount ?? 1
        nurseryUnavailable.value = false
        homeOnly.value = media.homeOnly === true
        homeOnlyAt = media.homeOnly ? performance.now() : -Infinity
        noteNoticesOffered(credential, media.alerts === true)
        rememberDirect(credential.deviceId, isDirect(media), wanted ? undefined : media.nursery, homeOnly.value)
        return media
      }
      const liveKitSource = (media: MediaTokenResponse, events: RoomSourceEvents): RoomSource => createLiveKitSource({
        wsUrl: media.wsUrl,
        token: media.token,
        // Native owns audio on iOS; never play a web audio track there.
        pictureOnly: nativeAudio,
        pictureWanted,
        pictureSmall: () => isPictureInWindow(videoElement),
        pixelDensity
      }, events)
      // Where direct streaming was on last time, it is tried first, and a token
      // is asked for only if it is needed.
      const remembered = directRemembered(credential.deviceId)
      const known = remembered && (target.value ?? remembered.home)
      let media: MediaAnswer | null = known ? null : await askForToken()
      if (stale()) return
      if (known) homeOnly.value = remembered?.homeOnly === true
      const sourceEvents = {
        track: attachTrack,
        trackGone: detachTrack,
        reconnecting: () => { state.value = 'reconnecting' },
        reconnected: () => { state.value = 'connected'; attempt = 0; refusedOnce = null; if (!atHome) recheckRoom() },
        lost: () => { videoAvailable.value = false; soundAvailable.value = false; scheduleRetry() },
        nurserySays: heardCapture,
        // It may be the nursery that left, and what it said with it. One still
        // here says it again within seconds.
        someoneLeft: () => heardCapture(null),
        controlSays: (message: unknown) => controlSays(message),
        moved: () => roomMoved(),
        renamed: (name: string) => {
          if (!live.value || name === live.value.displayName) return
          live.value = { ...live.value, displayName: name }
          recheckRoom()
        },
        // In the app only the picture moves.
        switching: () => { state.value = nativeAudio ? 'reconnecting' : 'switching' },
        outOfReach: (why: OutOfReach) => { if (!stale()) stayOut(why) },
        // The list says so on the page, and since when.
        nursery: (here: boolean) => { if (!stale() && listed()?.online === !here) recheckRoom() }
      }
      const room = media ? media.nursery : known
      if (room && (known || (media && isDirect(media)))) {
        next = openHomeRoom({
          credential,
          nurseryId: room.id,
          pictureWanted,
          detailWanted,
          pictureOnly: nativeAudio,
          liveKitNow: media ? !media.homeOnly : remembered?.away === true,
          ...(homeOnly.value && { homeOnlyAt }),
          // In the app native decides that the room is out of reach, by its sound. A picture goes on being tried.
          playedBefore: nativeAudio || playedHere,
          nurseryOff: () => !nurseries.stale.value && listed()?.online === false,
          homeOnly: () => homeOnly.value,
          // At home it may never ask for a token, which says the same.
          ticket: ({ alerts }) => { if (!stale()) noteNoticesOffered(credential, alerts === true) },
          refused: recheckRoom,
          liveKit: async events => {
            const token = media && !media.homeOnly ? media : await askForToken()
            // It lets one connection in; the next needs a new one.
            media = null
            if (token.homeOnly) throw new HomeOnlyError()
            return liveKitSource(token, events)
          }
        }, sourceEvents)
      }
      atHome = next !== null
      homeStreaming.value = atHome && !nativeAudio
      if (next && known) live.value = { id: known.id, displayName: known.displayName }
      if (!next) {
        media ??= await askForToken()
        if (stale()) return
        if (media.homeOnly) {
          // Neither way is open to this browser. Trying again changes nothing.
          connectionError.value = TOO_OLD
          state.value = 'error'
          return
        }
        next = liveKitSource(media, sourceEvents)
      }
      source = next
      await next.join()
      if (stale()) {
        next.leave()
        return
      }
      attempt = 0
      // At home that may never ask for a token, and this is a normal answer too.
      refusedOnce = null
      state.value = 'connected'
      recheckRoom()
    } catch (cause) {
      const refused = cause instanceof MonitorApiError && (cause.status === 401 || cause.status === 403)
      // A refusal for the credential still in use counts even when a newer
      // attempt superseded this one; an old credential's refusal does not.
      if (refused && credentials.credential.value?.deviceId === credential.deviceId) {
        next?.leave()
        if (refusedAgain(credential, !stale())) accessRemoved()
        return
      }
      if (stale()) {
        next?.leave()
        return
      }
      // Refused, but for a credential that has since been replaced: ignore it.
      if (refused) return
      if (cause instanceof MonitorApiError && cause.reason === 'nursery_removed') {
        nurseryRemoved(cause.nurseryName ?? null)
        recheckNativeAudio()
        return
      }
      if (cause instanceof MonitorApiError && cause.status === 404 && cause.message === NURSERY_NOT_FOUND) {
        // Retrying can't help; the parent has to pick another room. Never pick
        // one for them. Native audio is left trying, so with the phone locked
        // its alarm still says this room was lost.
        nurseryUnavailable.value = true
        connectionError.value = `${nurseryName.value ?? 'This nursery'} is no longer available to this phone. Choose another room.`
        state.value = 'error'
        return
      }
      connectionError.value = cause instanceof Error ? cause.message : 'Could not connect to the nursery'
      scheduleRetry()
    }
  }

  const setVideoElement = (element: HTMLVideoElement | null): void => {
    // Vue passes the same element again on every redraw; attaching it again would restart the picture.
    if (element === videoElement) return
    closePictureWindow(videoElement)
    if (videoElement && videoTrack) videoTrack.detach(videoElement)
    videoElement = element
    if (videoElement && videoTrack) videoTrack.attach(videoElement)
  }

  const stopFollowingElement = (): void => {
    audioElement?.removeEventListener('volumechange', onElementVolumeChange)
    audioElement?.removeEventListener('pause', onElementPlayState)
    audioElement?.removeEventListener('playing', onElementPlayState)
  }

  const setAudioElement = (element: HTMLAudioElement | null): void => {
    if (element === audioElement) return
    if (audioElement && audioTrack) audioTrack.detach(audioElement)
    stopFollowingElement()
    audioElement = element
    audioElement?.addEventListener('volumechange', onElementVolumeChange)
    audioElement?.addEventListener('pause', onElementPlayState)
    audioElement?.addEventListener('playing', onElementPlayState)
    // No element, no sound: detaching it must silence the graph too (Safari
    // keeps feeding it from the stream). A new element rebuilds it below.
    if (!audioElement) disconnectListenGraph()
    if (audioElement && audioTrack) {
      audioTrack.attach(audioElement)
      // The track arrived before the element: build the graph now.
      if (!listenGraph) connectListenGraph()
      applyElementOutput()
      syncListenContextState()
    }
  }

  // The parent changed this room's volume (RoomVolume.vue), or the server says that
  // it is another room than the page thought. It changes only what is heard: every
  // check looks at the sound before it.
  watch([nurseryId, listenBoost], ([room, boost]) => {
    if (!nativeAudio) listenGraph?.setBoost(boost)
    else if (nativeStarted && room) void sendNativeBoost(boost, room)
  }, { flush: 'sync' })

  const setBackgroundSound = (enabled: boolean): void => {
    backgroundSound.value = enabled
    writeBackgroundSound(enabled)
    // Over another app the room would be seen and not heard.
    if (!enabled) closePictureWindow()
    if (nativeAudio) void MonitorAudio.setBackgroundAudio({ enabled }).catch(() => undefined)
  }

  const setMuted = (value: boolean): void => {
    if (nurseryId.value) setRoomMuted(nurseryId.value, value)
    applyMuted(value)
  }
  const applyMuted = (value: boolean): void => {
    muted.value = value
    if (nativeAudio) {
      void MonitorAudio.setMuted({ muted: value, ...onlyThis }).catch(() => undefined)
      return
    }
    applyQuiet()
  }
  const applyQuiet = (): void => {
    if (listenGraph) listenGraph.setMuted(quiet())
    else if (audioElement) audioElement.muted = quiet()
  }
  /** While the parent talks to this room, so that the phone doesn't send its own sound back to it. */
  const hush = (on: boolean): void => {
    hushed = on
    hushedAt = performance.now()
    if (!nativeAudio) applyQuiet()
    // Letting go ends it for any room.
    else void MonitorAudio.setTalking({ talking: on, nurseryId: nurseryId.value ?? '' }).catch(() => undefined)
  }

  /** Plays the picture again if the browser paused it; call it from a tap. */
  const resumePicture = (): void => {
    // A window that iOS didn't close took it (pictureWindow.ts).
    if (videoElement && videoTrack && !videoElement.srcObject) videoTrack.attach(videoElement)
    if (videoElement && videoTrack) void videoElement.play().catch(() => undefined)
  }

  /** For "Try again", straight from the tap. */
  const retryPicture = (): void => {
    if (blank()) attachPictureAgain()
    else resumePicture()
  }

  const enableAudio = async (): Promise<void> => {
    resumePicture()
    if (nativeAudio) {
      const credential = credentials.credential.value
      if (removedNursery.value) return
      if (credential && credential.role !== 'monitor') await startNativeNow(credential)
      return
    }
    deafWatch.tap()
    // A tap is the user gesture iOS needs to start (or restart) Web Audio, so
    // resume before any await, while the gesture still counts.
    const resuming = listenContext && (listenGraph || !audioTrack) ? resumeListenContext() : null
    // Said as soon as it is so: with the connection down, the rest may fail or never answer.
    void resuming?.then(syncListenContextState)
    // Never LiveKit's own startAudio(): the only element is this one, and on an
    // iPhone it would add a silent one of its own and play and stop that with the page.
    // Without a track, play() would wait for one and never settle.
    if (audioElement && audioTrack) await audioElement.play()
    applyElementOutput()
    if (resuming) {
      await resuming
      syncListenContextState()
      return
    }
    audioBlocked.value = audioTrack ? elementBlocked(audioElement?.paused === true) : false
  }

  const handleVisibility = (): void => {
    source?.setPictureWanted(pictureWanted())
    if (isLeft()) {
      leftTimer ??= setTimeout(() => {
        leftTimer = null
        if (isLeft() && (source || retryTimer || state.value === 'connecting')) sleep()
      }, LEFT_MS)
    }
    if (!pictureWanted()) return
    // Nor does it wait any longer for its next try. Somebody who left home may be back.
    const again = wake() || (nativeAudio && retryTimer !== null) || state.value === 'away'
    if (again) {
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      attempt = 0
      void connect()
    }
    // Phones pause the picture of a page that was away.
    resumePicture()
    // Allowed without a tap only sometimes. If not, the page says so.
    if (listenGraph) void resumeListenContext().finally(syncListenContextState)
    lookAtListenContext()
    elementKeeper.seen()
    checkSound()
  }
  if (typeof document !== 'undefined') {
    window.addEventListener('online', handleOnline)
  }
  const stopPictureSeen = typeof document === 'undefined' ? () => undefined : onPictureSeen(handleVisibility)
  onBeforeUnmount(() => {
    disposed = true
    if (restartTimer) clearTimeout(restartTimer)
    if (blankTimer) clearTimeout(blankTimer)
    stopPictureSeen()
    window.removeEventListener('online', handleOnline)
    disconnect()
    listenContext = null
    if (!nativeAudio) releaseListenContext(listenHolder)
    stopFollowingElement()
    void nativeListener?.then(handle => handle.remove()).catch(() => undefined)
  })

  return {
    nurseryCapture: readonly(nurseryCapture),
    credential: credentials.credential,
    credentialReady: credentials.ready,
    state: readonly(state),
    error,
    muted: readonly(muted),
    audioBlocked: readonly(audioBlocked),
    /** Something took the sound away after it had played here, and the page is getting it back. */
    soundHold,
    videoAvailable: readonly(videoAvailable),
    /** Whether the picture on screen is moving; a track alone doesn't say so. */
    picture: pictureWatch.picture,
    resumePicture,
    retryPicture,
    /** This family watches on the home Wi-Fi alone. */
    homeOnly: readonly(homeOnly),
    /** Why, while `state` is 'away'. */
    outOfReach: readonly(outOfReach),
    /** For "Try again" then: also whether the family may watch from anywhere by now. */
    tryAgain: async (): Promise<void> => {
      homeOnlyAt = -Infinity
      await connect()
    },
    soundAvailable: readonly(soundAvailable),
    homeStreaming: readonly(homeStreaming),
    nativeAudio,
    nativeStatus: readonly(nativeStatus),
    /** Why native audio failed to start, if it did. */
    nativeError: readonly(nativeError),
    /** Native audio could not start at all. A tap tries at once (enableAudio). */
    nativeCantStart: computed(() => nativeCantStart.value && nativeStatus.value?.state === 'stopped' && !['disabled', 'error', 'away'].includes(state.value) && !leavingFamily.value),
    /** Native audio exists but is not playing (it stopped, or failed to start). */
    nativeAudioStopped: computed(() => nativeAudio && !['error', 'away'].includes(state.value) && nativeStatus.value?.state === 'stopped'),
    readmit,
    loadCredential: credentials.load,
    saveCredential: credentials.save,
    connect,
    disconnect,
    /** Asks the iPad something about its light, on the connection that brings the picture. False if it can't be asked now. */
    tellRoom: (message: PhoneSays): boolean => state.value === 'connected' && (source?.tell?.(message) ?? false),
    /** Its answers go to this one listener. */
    listenToRoom: (heard: typeof controlSays, moved: typeof roomMoved = () => undefined): void => { controlSays = heard; roomMoved = moved },
    /** The room playing now, or being connected to. */
    nurseryId,
    nurseryName,
    severalNurseries,
    nurseryUnavailable: readonly(nurseryUnavailable),
    /** It was removed from the family, and no other has been picked. */
    nurseryRemoved: computed(() => removedNursery.value !== null),
    switchNursery,
    leave,
    accessRemovedMessage: ACCESS_REMOVED,
    setVideoElement,
    setAudioElement,
    setMuted,
    hush,
    /** Who talks to the room now: nobody hears it meanwhile. */
    talks: computed((): RoomTalks | null => {
      if (state.value !== 'connected') return null
      if (!nativeAudio) return talks.value
      const native = nativeStatus.value
      return !native?.nurseryId || native.nurseryId === nurseryId.value ? native?.talks ?? null : null
    }),
    /** How the parent can talk to this room now (useTalk.ts). */
    talkLine: () => state.value === 'connected' ? source?.talk?.() ?? null : null,
    backgroundSound: readonly(backgroundSound),
    setBackgroundSound,
    enableAudio,
    /** How loud the room is just now as it plays here, before volume; null while nothing does. For show: `soundReceived` is the proof. */
    soundLevel: async (): Promise<number | null> => {
      if (quiet()) return null
      if (nativeAudio) return (await MonitorAudio.getLevel({ nurseryId: nurseryId.value ?? undefined }).catch(() => null))?.level ?? null
      return listenGraph && soundAvailable.value && listenContextPlays() ? listenGraph.peak(LEVEL_MS) : null
    },
    /** What has arrived of the room's sound, whether or not it is being heard. Null while there is none. */
    soundReceived: async (): Promise<SoundReceived | null> => {
      checkSound()
      const now = performance.now()
      const talked = cover.look(source?.talk?.()?.iPad() ?? null, now)
      // The iPad says so a moment longer than the parent held the button.
      talks.value = !talked.talks ? null : hushed || now - hushedAt < OWN_TALK_ENDS_MS ? 'you' : 'someone'
      const bytes = await source?.soundBytes() ?? null
      if (bytes === null) return null
      if (talked.covered) {
        // Nor does it say anything about what this device plays.
        energyBefore = null
        return { bytes, peak: null, covered: talked.alive ? 'alive' : 'unknown' }
      }
      // Measured in our own graph: WebRTC's figures read zero in Chrome while
      // the element is muted, which it always is next to the graph.
      const peak = listenGraph && listenContext?.state === 'running' ? listenGraph.peak() : null
      if (!homeStreaming.value) return { bytes, peak: roomPeak(peak, null) }
      const said = source?.microphoneLevel?.() ?? null
      // Already before the element takes over, so that its first second can be told from none.
      const speaker = noteOutput(roomPeak(peak, null), await source?.soundEnergy?.() ?? null, said)
      const heard = roomPeak(peak, said)
      // It arrives, but nothing of it was ever measured on its way to the speaker: not to be called heard.
      const doubted = said !== null && said > 0 && (listenGraph !== null || elementOnly) && !deafWatch.proven()
      return { bytes, peak: doubted ? null : heard, speaker }
    }
  }
}

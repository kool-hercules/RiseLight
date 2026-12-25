import { computed, onBeforeUnmount, readonly, ref, shallowReactive, watch, type Ref } from 'vue'
import type { LocalAudioTrack, LocalVideoTrack, Room } from 'livekit-client'
import type { Settings } from '../types'
import type { MonitorConnectionState } from '../types/monitor'
import { getMediaToken, MonitorApiError } from '../utils/monitorApi'
import { uniqueDeviceCount } from '../utils/monitorIdentity'
import { setNativeAudioMode } from '../utils/nativeMonitorAudio'
import { borrowForLiveKit, createNurseryCapture, type CaptureKind } from '../utils/nurseryCapture'
import { parseNurseryNews } from '../utils/nurseryNews'
import { CAPTURE_ATTRIBUTE, CAPTURE_TOPIC, encodeCapture, type CapturePermission, type CaptureReport } from '../utils/nurseryStatus'
import { canOpenQuietly, captureClosed, captureOpened, capturePermission, captureRefused, captureWaitInterrupted, captureWorked } from '../utils/capturePermission'
import { useMonitorCredential } from './useMonitorCredential'
import { useMonitorDevices } from './useMonitorDevices'
import { useNurseryIdentity } from './useNurseryIdentity'

/** How often a waiting phone is told that the camera needs a tap here. */
export const WAITING_MS = 3_000
/** Opening takes less than this unless somebody has to answer first. A slow camera isn't a question.
 * All less than OPEN_LIMIT_MS: a request given up on must already count as waiting for permission, not as broken. */
const ASKING_MS: Record<CapturePermission, number> = { ask: 1_500, blocked: 1_500, unsure: 4_000, ready: 8_000 }
/** Checks in a row that find a track muted by the system. Browsers mute one briefly as it starts. */
const MUTED_CHECKS = 3
/** How often an idle nursery looks at its permission again. Nothing is opened or sent. */
const RECHECK_MS = 60_000

// How long the camera or microphone may take to open, for us or for LiveKit
// sending them again after a reconnect.
const OPEN_LIMIT_MS = 10_000
const WAITING_FOR_PERMISSION = 'The camera or microphone is waiting for permission'

export const useMonitorPublisher = (settings: Readonly<Ref<Settings>>) => {
  const credentials = useMonitorCredential()
  const devices = useMonitorDevices()
  const identity = useNurseryIdentity()
  const state = ref<MonitorConnectionState>('disabled')
  const viewerCount = ref(0)
  const error = ref<string | null>(null)
  const cameraFacing = ref<'user' | 'environment'>('user')
  // Both the camera and the microphone are being sent.
  const publishing = ref(false)
  // Whether they will open when a parent joins, with nobody here to tap Allow.
  const capture = ref<CapturePermission>('ask')
  // They would not open the last time, or stopped, for another reason. Kept
  // until they open again: nobody watching doesn't make them work.
  const failed = ref(false)
  // Requests the browser seems to be waiting for somebody to allow. There can
  // be several: one is given up on after a while, but stays on the screen.
  const prompts = shallowReactive(new Set<symbol>())
  const asking = computed(() => prompts.size > 0)
  // The system has silenced a live track (a call, another app).
  const interrupted = ref(false)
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

  // Direct streaming on the home Wi-Fi is on for this family. LiveKit then sends
  // copies of the camera and microphone; otherwise it opens and owns them.
  let direct = false
  const owner = createNurseryCapture(() => released())

  const liveKit = () => import('livekit-client')

  // A chosen camera wins; otherwise the front/back flip decides. A pinned
  // 15 fps stops auto-exposure lengthening exposure in a dark room, so the
  // frame rate is a range that may drop to 5 fps. `plain` is the fixed-15
  // fallback for browsers that reject the range.
  const videoOptions = (plain = false) => ({
    ...(devices.cameraId.value ? { deviceId: { exact: devices.cameraId.value } } : { facingMode: cameraFacing.value }),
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
  let timesCaptured = 0
  const captured = (): void => {
    timesCaptured++
    failed.value = false
    // Whatever still waits was asked before this, and no longer matters.
    prompts.clear()
    unanswered.clear()
    captureWorked()
    void checkCapture()
  }
  const captureFailed = (cause: unknown): void => {
    failed.value = !isRefusal(cause)
    if (failed.value) return
    capture.value = 'blocked'
    captureRefused()
  }
  const released = (): void => {
    if (videoTrack || audioTrack || previewTrack || owner.inUse()) return
    captureClosed()
    void checkCapture()
  }

  /** Something is being opened. Slow means somebody has to answer first. Call the result when it is over. */
  const waiting = (): (() => void) => {
    const prompt = Symbol('prompt')
    const timer = setTimeout(() => { prompts.add(prompt) }, ASKING_MS[capture.value])
    return () => {
      clearTimeout(timer)
      prompts.delete(prompt)
    }
  }
  const recorded = async <T>(open: () => Promise<T>): Promise<T> => {
    const before = timesCaptured
    const over = waiting()
    try {
      const opened = await open()
      captureOpened()
      return opened
    } catch (cause) {
      // Also with nobody watching any more. Not if both have worked since.
      if (!publishing.value && timesCaptured === before) captureFailed(cause)
      throw cause
    } finally {
      over()
    }
  }

  // Requests that got no answer in time: a prompt nobody has tapped, or a
  // device that hangs. No failure: it may still be allowed.
  const unanswered = new Set<Promise<unknown>>()
  const inTime = <T>(opening: Promise<T>, close: (opened: T) => void, answered: () => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let late = false
      const limit = setTimeout(() => {
        late = true
        unanswered.add(opening)
        reject(new Error(WAITING_FOR_PERMISSION))
      }, OPEN_LIMIT_MS)
      opening.then(opened => {
        clearTimeout(limit)
        if (!late) return resolve(opened)
        // Nobody is waiting for this one any more, but it does open now.
        close(opened)
        released()
        unanswered.delete(opening)
        answered()
      }, cause => {
        clearTimeout(limit)
        if (!late) return reject(cause)
        unanswered.delete(opening)
        // A later request may have worked meanwhile.
        if (!(videoTrack && audioTrack)) attemptFailed(cause)
      })
    })

  type Track = LocalVideoTrack | LocalAudioTrack
  const forLiveKit = async <T extends Track>(kind: CaptureKind, open: () => Promise<T>): Promise<T> => {
    if (!direct) return open()
    const created: T = await borrowForLiveKit(owner, kind, open, () => restartEnded(created))
    return created
  }
  /** `answered`: what to do if it opens after its time limit. It has been closed again by then. */
  const openDevice = <T extends Track>(kind: CaptureKind, open: () => Promise<T>, answered = tryCapture): Promise<T> =>
    inTime(forLiveKit(kind, () => recorded(open)), opened => opened.stop(), answered)
  /** For the preview on this screen, which changes camera by itself and is never shared. */
  const openPreview = (open: () => Promise<LocalVideoTrack>): Promise<LocalVideoTrack> =>
    inTime(recorded(open), opened => opened.stop(), tryCapture)
  /** For one that is open already, not shared, and changes to another device. */
  const reopenDevice = (track: Track, reopen: () => Promise<unknown>): Promise<unknown> =>
    inTime(recorded(reopen), () => { if (track !== videoTrack && track !== audioTrack && track !== previewTrack) track.stop() }, tryCapture)

  // Never prompts.
  const checkCapture = async (): Promise<void> => { capture.value = await capturePermission() }

  // A parent with no picture or sound must hear why. The phone may still be
  // connecting when the first one goes out, so it repeats until everything
  // runs or nobody is watching. Older phones ignore it.
  // report() is the one place reports leave from. It reaches the phones in the
  // LiveKit room; phones watching directly are to be told from here as well,
  // and count as watching in tellWatching().
  let waitingTimer: ReturnType<typeof setInterval> | null = null
  let mutedChecks = 0
  let troubled = false
  const report = (value: CaptureReport): void => {
    void room?.localParticipant.publishData(encodeCapture(value), { reliable: true, topic: CAPTURE_TOPIC }).catch(() => undefined)
  }
  const tellWatching = (): void => {
    if (!room || viewerCount.value === 0) {
      if (waitingTimer) clearInterval(waitingTimer)
      waitingTimer = null
      // Whatever took it may still have it when the next parent looks.
      if (interrupted.value) failed.value = true
      interrupted.value = false
      mutedChecks = 0
      troubled = false
      return
    }
    const muted = publishing.value && [videoTrack, audioTrack].some(track => track?.mediaStreamTrack?.muted)
    mutedChecks = muted ? mutedChecks + 1 : 0
    interrupted.value = mutedChecks >= MUTED_CHECKS
    const trouble = asking.value && !publishing.value ? 'ask'
      : interrupted.value || failed.value ? 'failed'
        : publishing.value ? null : capture.value === 'blocked' ? 'blocked' : null
    if (trouble) report(trouble)
    else if (troubled && publishing.value) report('ready')
    troubled = trouble !== null || (troubled && !publishing.value)
  }
  watch([publishing, viewerCount], () => {
    if (viewerCount.value > 0) waitingTimer ??= setInterval(tellWatching, WAITING_MS)
    if (publishing.value || viewerCount.value === 0) tellWatching()
  })

  // The phones' list asks the server, which reads this from the room.
  const announceCapture = (): void => {
    if (room?.state !== 'connected') return
    const value: CaptureReport = asking.value ? 'ask' : failed.value || interrupted.value ? 'failed' : capture.value
    void room.localParticipant.setAttributes?.({ [CAPTURE_ATTRIBUTE]: value }).catch(() => undefined)
  }
  watch([capture, asking, failed, interrupted, state], announceCapture)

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
  const stopPublishingNow = async (releaseSession = true): Promise<void> => {
    // Stop the hardware first: an unpublish can be slow, and the camera and
    // microphone must not stay on while it runs.
    const from = publishedTo ?? room
    const video = videoTrack
    const audio = audioTrack
    videoTrack = null
    audioTrack = null
    publishedTo = null
    publishing.value = false
    video?.stop()
    audio?.stop()
    // Here, so a slow unpublish can't delay it.
    if (video || audio) released()
    if (from) await unpublish(from, [video, audio])
    if (releaseSession && !previewTrack && !owner.inUse()) await setNativeAudioMode('light')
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
  const retryCapture = async (cause: unknown): Promise<void> => {
    if ((isRefusal(cause) || unanswered.size > 0) && !await canOpenQuietly()) return
    captureTimer ??= setTimeout(() => {
      captureTimer = null
      tryCapture()
    }, Math.min(30_000, 1_000 * 2 ** captureFailures++))
  }

  // Every failed attempt to send the camera and microphone ends here, one that
  // fails after its time limit included.
  const attemptFailed = (cause: unknown, target = room): void => {
    // Switched off (or the room replaced) mid-step: closing the room makes
    // the publish in flight fail, which is not an error worth showing.
    if (!target || !stillWantsPublishing(target)) return
    error.value = cause instanceof Error ? cause.message : 'Camera or microphone could not start'
    state.value = 'error'
    // Not `failed`: the devices' own failures are recorded already, and this may
    // be the network's.
    void retryCapture(cause)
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
      attemptFailed(cause, target)
    }
  }

  const publishTo = async (target: Room): Promise<void> => {
    const { createLocalAudioTrack, createLocalVideoTrack, Track, TrackEvent, VideoPresets } = await liveKit()
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    if (unanswered.size > 0 && !await canOpenQuietly()) throw new Error(WAITING_FOR_PERMISSION)
    // iOS: microphone capture needs the record-capable audio session.
    if (!videoTrack || !audioTrack) await setNativeAudioMode('nursery')
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    if (!videoTrack) {
      const created = await openDevice('video', () => withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack))
      created.on(TrackEvent.Ended, () => restartEnded(created))
      created.on(TrackEvent.Restarted, () => reopened(created))
      videoTrack = created
      if (!stillWantsPublishing(target)) return stopPublishingNow()
      publishedTo = target
      await target.localParticipant.publishTrack(created, { source: Track.Source.Camera, simulcast: true })
      if (!stillWantsPublishing(target)) return stopPublishingNow()
    }
    if (!audioTrack) {
      const created = await openDevice('audio', () => createLocalAudioTrack(audioOptions()))
      created.on(TrackEvent.Ended, () => restartEnded(created))
      created.on(TrackEvent.Restarted, () => reopened(created))
      audioTrack = created
      if (!stillWantsPublishing(target)) return stopPublishingNow()
      publishedTo = target
      // No Opus DTX: it swaps whatever its voice detector calls silence for
      // comfort noise, and quiet stirring in a dark nursery is exactly that.
      await target.localParticipant.publishTrack(created, { source: Track.Source.Microphone, dtx: false })
      if (!stillWantsPublishing(target)) return stopPublishingNow()
    }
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
      failed.value = true
      await stopPublishingNow(false)
      await syncPublishingNow()
    }).catch(cause => {
      error.value = cause instanceof Error ? cause.message : 'Camera or microphone could not restart'
    })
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
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
    // Leave the room at once, so nothing more can be published to it. If
    // monitoring is switched back on, that connect opens a new room.
    const closing = room
    room = null
    viewerCount.value = 0
    state.value = 'disabled'
    closing?.disconnect()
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
    if (room) {
      // A reconnect replaces the room: its tracks stop with it.
      const previous = room
      room = null
      viewerCount.value = 0
      void stopPublishing()
      previous.disconnect()
    }
    state.value = 'connecting'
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
      const media = await getMediaToken(credential)
      if (!current()) return abandon()
      direct = media.direct === true
      if (media.nursery) identity.heard(media.nursery)
      const opened = new Room({ adaptiveStream: true, dynacast: true })
      nextRoom = opened
      room = opened
      // Events from a room that has been replaced or closed are ignored: the
      // room in use owns the state, the viewer count and the tracks.
      const own = <A extends unknown[]>(handler: (...args: A) => void) => (...args: A): void => {
        if (room === opened) handler(...args)
      }
      opened.on(RoomEvent.ParticipantConnected, own(updateViewers))
      opened.on(RoomEvent.ParticipantDisconnected, own(updateViewers))
      opened.on(RoomEvent.RoomMetadataChanged, own((metadata: string) => {
        const news = parseNurseryNews(metadata)
        if (news) identity.announced(news)
      }))
      opened.on(RoomEvent.Reconnecting, own(() => { state.value = 'reconnecting' }))
      // From the moment LiveKit starts sending the tracks again it waits for the
      // camera and microphone without a limit, and says nothing meanwhile.
      let resending: ReturnType<typeof setTimeout> | undefined
      let resent: (() => void) | undefined
      opened.on(RoomEvent.LocalTrackUnpublished, own(() => {
        if (opened.state !== 'reconnecting') return
        resending ??= setTimeout(own(() => { resent?.(); void connect() }), OPEN_LIMIT_MS)
        // Shared copies are sent again as they are; nothing is opened.
        if (!direct) resent ??= waiting()
      }))
      opened.on(RoomEvent.ConnectionStateChanged, connection => {
        if (connection === 'reconnecting') return
        clearTimeout(resending)
        resending = undefined
        resent?.()
        resent = undefined
      })
      opened.on(RoomEvent.Reconnected, own(() => { state.value = 'connected'; reconnectAttempt = 0; updateViewers() }))
      opened.on(RoomEvent.Disconnected, own(reason => {
        room = null
        viewerCount.value = 0
        void stopPublishing()
        if (reason !== DisconnectReason.CLIENT_INITIATED) scheduleReconnect()
      }))
      // LiveKit prepares a peer connection before it reaches the server, and
      // leaves it open if it never does. Each retry would add one.
      const { engine } = opened
      await opened.connect(media.wsUrl, media.token, { autoSubscribe: false }).catch(cause => {
        void engine?.pcManager?.close().catch(() => undefined)
        throw cause
      })
      if (!current()) return abandon()
      reconnectAttempt = 0
      state.value = 'connected'
      updateViewers()
    } catch (cause) {
      // Overtaken while failing: the newer attempt (or the switch-off) owns
      // the state now, so neither report this failure nor retry it.
      if (!current()) return abandon()
      error.value = cause instanceof Error ? cause.message : 'Monitor could not connect'
      // A revoked or unknown device will never succeed; stop retrying.
      if (cause instanceof MonitorApiError && (cause.status === 401 || cause.status === 403)) {
        error.value = 'This device no longer has access to the monitor'
        state.value = 'error'
        return
      }
      scheduleReconnect()
    }
  }

  // Joining another family (JoinFamily.vue) keeps this device's ID but gives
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

  const flipCamera = async (): Promise<void> => {
    cameraFacing.value = cameraFacing.value === 'user' ? 'environment' : 'user'
    devices.selectCamera(null)
    await serial(async () => {
      if (previewElement) await previewCameraNow(previewElement)
      // Direct phones are sent the new one too.
      owner.renew('video')
      // While LiveKit reconnects no parent is listed, but it would send the old camera.
      if (viewerCount.value > 0 || videoTrack) {
        await stopPublishingNow(false)
        await syncPublishingNow()
      }
    })
  }

  const previewCameraNow = async (element: HTMLVideoElement): Promise<void> => {
    try {
      const { createLocalAudioTrack, createLocalVideoTrack, VideoPresets } = await liveKit()
      await stopCameraPreviewNow(false)
      await setNativeAudioMode('nursery')
      previewElement = element
      previewTrack = await openPreview(() => withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack))
      previewTrack.attach(element)

      // Confirm microphone permission during setup as well, then release it.
      const microphoneCheck = await openDevice('audio', () => createLocalAudioTrack(audioOptions()))
      microphoneCheck.stop()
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
    if (releaseSession && !videoTrack && !audioTrack && !owner.inUse()) await setNativeAudioMode('light')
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
      const { createLocalAudioTrack, createLocalVideoTrack, VideoPresets } = await liveKit()
      if (!videoTrack && !previewTrack) {
        await setNativeAudioMode('nursery')
        ;(await openDevice('video', () => withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack), answered)).stop()
        if (!wanted()) return released()
      }
      if (!audioTrack) (await openDevice('audio', () => createLocalAudioTrack(audioOptions()), answered)).stop()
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
  const allowCapture = (): Promise<void> => checkBoth(2)

  const previewCamera = (element: HTMLVideoElement): Promise<void> => serial(() => previewCameraNow(element))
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
    if (direct || owner.inUse(kind)) {
      owner.renew(kind)
      if (live) await stopPublishingNow(false)
    } else if (live) {
      publishing.value = false
      try {
        await reopenDevice(live, restart)
      } catch (cause) {
        const from = publishedTo ?? room
        if (live === videoTrack) videoTrack = null
        else audioTrack = null
        live.stop()
        released()
        if (from) await unpublish(from, [live])
        throw cause
      }
    }
    // Marks it as streaming again, or opens what an earlier failure closed.
    if (viewerCount.value > 0) await syncPublishingNow()
  }
  const switched = (kind: string, change: () => Promise<void>): void => {
    void serial(change).catch(cause => { error.value = cause instanceof Error ? cause.message : `Could not switch ${kind}` })
  }
  watch(devices.cameraId, () => {
    const live = videoTrack
    const preview = previewTrack
    switched('camera', async () => {
      const { VideoPresets } = await liveKit()
      const restart = (track: LocalVideoTrack) => withFrameRateFallback(VideoPresets.h720.resolution, options => track.restartTrack(options))
      // The live one last: whether that works is what counts.
      if (preview && preview === previewTrack) {
        await reopenDevice(preview, () => restart(preview)).catch(cause => { if (!live) throw cause })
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
  }
  const onVisible = (): void => {
    if (document.visibilityState === 'visible' && settings.value.monitorEnabled) void checkCapture()
  }
  void checkCapture()
  const recheckTimer = setInterval(onVisible, RECHECK_MS)
  document.addEventListener('visibilitychange', onVisibilityChange)

  onBeforeUnmount(() => {
    disposed = true
    document.removeEventListener('visibilitychange', onVisibilityChange)
    if (waitingTimer) clearInterval(waitingTimer)
    clearInterval(recheckTimer)
    if (captureTimer) clearTimeout(captureTimer)
    void stopCameraPreview()
    void disconnect()
  })

  return {
    state: readonly(state),
    viewerCount: readonly(viewerCount),
    error: readonly(error),
    cameraFacing: readonly(cameraFacing),
    publishing: readonly(publishing),
    capture: readonly(capture),
    asking,
    failed: computed(() => failed.value || interrupted.value),
    allowCapture,
    connect,
    disconnect,
    flipCamera,
    previewCamera,
    stopCameraPreview
  }
}

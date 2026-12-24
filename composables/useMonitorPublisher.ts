import { computed, onBeforeUnmount, readonly, ref, watch, type Ref } from 'vue'
import type { LocalAudioTrack, LocalVideoTrack, Room } from 'livekit-client'
import type { Settings } from '../types'
import type { MonitorConnectionState } from '../types/monitor'
import { getMediaToken, MonitorApiError } from '../utils/monitorApi'
import { uniqueDeviceCount } from '../utils/monitorIdentity'
import { setNativeAudioMode } from '../utils/nativeMonitorAudio'
import { parseNurseryNews } from '../utils/nurseryNews'
import { CAPTURE_ATTRIBUTE, CAPTURE_TOPIC, encodeCapture, type CapturePermission, type CaptureReport } from '../utils/nurseryStatus'
import { captureClosed, captureOpened, capturePermission, captureRefused, captureWaitInterrupted, captureWorked } from '../utils/capturePermission'
import { useMonitorCredential } from './useMonitorCredential'
import { useMonitorDevices } from './useMonitorDevices'
import { useNurseryIdentity } from './useNurseryIdentity'

/** How often a waiting phone is told that the camera needs a tap here. */
export const WAITING_MS = 3_000
/** Opening takes less than this unless somebody has to answer first. A slow camera isn't a question. */
const ASKING_MS: Record<CapturePermission, number> = { ask: 1_500, blocked: 1_500, unsure: 4_000, ready: 10_000 }
/** Checks in a row that find a track muted by the system. Browsers mute one briefly as it starts. */
const MUTED_CHECKS = 3
/** How often an idle nursery looks at its permission again. Nothing is opened or sent. */
const RECHECK_MS = 60_000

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
  // The browser is waiting for somebody to tap Allow.
  const asking = ref(false)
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

  const captured = (): void => {
    failed.value = false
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
    if (videoTrack || audioTrack || previewTrack) return
    captureClosed()
    void checkCapture()
  }

  // Every request for the camera or microphone goes through here.
  const opening = async <T>(open: () => Promise<T>): Promise<T> => {
    const timer = setTimeout(() => { asking.value = true }, ASKING_MS[capture.value])
    try {
      const opened = await open()
      captureOpened()
      return opened
    } catch (cause) {
      captureFailed(cause)
      throw cause
    } finally {
      clearTimeout(timer)
      asking.value = false
    }
  }

  // Never prompts.
  const checkCapture = async (): Promise<void> => { capture.value = await capturePermission() }

  // A parent with no picture or sound must hear why. The phone may still be
  // connecting when the first one goes out, so it repeats until everything
  // runs or nobody is watching. Older phones ignore it.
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
    const trouble = interrupted.value || failed.value ? 'failed'
      : publishing.value ? null
        : asking.value ? 'ask' : capture.value === 'blocked' ? 'blocked' : null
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
    const value: CaptureReport = failed.value || interrupted.value ? 'failed' : capture.value
    void room.localParticipant.setAttributes?.({ [CAPTURE_ATTRIBUTE]: value }).catch(() => undefined)
  }
  watch([capture, failed, interrupted, state], announceCapture)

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
    if (from && video) await from.localParticipant.unpublishTrack(video).catch(() => undefined)
    if (from && audio) await from.localParticipant.unpublishTrack(audio).catch(() => undefined)
    if (video || audio) released()
    if (releaseSession && !previewTrack) await setNativeAudioMode('light')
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
      // Switched off (or the room replaced) mid-step: closing the room makes
      // the publish in flight fail, which is not an error worth showing.
      if (!stillWantsPublishing(target)) return
      if (capture.value !== 'blocked') failed.value = true
      throw cause
    }
  }

  const publishTo = async (target: Room): Promise<void> => {
    const { createLocalAudioTrack, createLocalVideoTrack, Track, TrackEvent, VideoPresets } = await liveKit()
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    // iOS: microphone capture needs the record-capable audio session.
    if (!videoTrack || !audioTrack) await setNativeAudioMode('nursery')
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    if (!videoTrack) {
      const created = await opening(() => withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack))
      created.on(TrackEvent.Ended, () => restartEnded(created))
      videoTrack = created
      if (!stillWantsPublishing(target)) return stopPublishingNow()
      publishedTo = target
      await target.localParticipant.publishTrack(created, { source: Track.Source.Camera, simulcast: true })
      if (!stillWantsPublishing(target)) return stopPublishingNow()
    }
    if (!audioTrack) {
      const created = await opening(() => createLocalAudioTrack(audioOptions()))
      created.on(TrackEvent.Ended, () => restartEnded(created))
      audioTrack = created
      if (!stillWantsPublishing(target)) return stopPublishingNow()
      publishedTo = target
      // No Opus DTX: it swaps whatever its voice detector calls silence for
      // comfort noise, and quiet stirring in a dark nursery is exactly that.
      await target.localParticipant.publishTrack(created, { source: Track.Source.Microphone, dtx: false })
      if (!stillWantsPublishing(target)) return stopPublishingNow()
    }
    publishing.value = true
    captured()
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
      if (state.value !== 'error' || room?.state !== 'connected') return
      state.value = 'connected'
      error.value = null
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
      opened.on(RoomEvent.Reconnected, own(() => { state.value = 'connected'; reconnectAttempt = 0; updateViewers() }))
      opened.on(RoomEvent.Disconnected, own(reason => {
        room = null
        viewerCount.value = 0
        void stopPublishing()
        if (reason !== DisconnectReason.CLIENT_INITIATED) scheduleReconnect()
      }))
      await opened.connect(media.wsUrl, media.token, { autoSubscribe: false })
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
      if (viewerCount.value > 0) {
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
      previewTrack = await opening(() => withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack))
      previewTrack.attach(element)

      // Confirm microphone permission during setup as well, then release it.
      const microphoneCheck = await opening(() => createLocalAudioTrack(audioOptions()))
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
    if (releaseSession && !videoTrack && !audioTrack) await setNativeAudioMode('light')
  }

  const clearError = (): void => {
    error.value = null
    if (state.value === 'error' && room?.state === 'connected') state.value = 'connected'
  }

  // Opens both for a moment while someone is here to tap Allow, then closes
  // them. If a parent is already waiting, it starts the picture instead.
  const allowCapture = (): Promise<void> => serial(async () => {
    if (videoTrack && audioTrack) return
    try {
      const { createLocalAudioTrack, createLocalVideoTrack, VideoPresets } = await liveKit()
      if (!videoTrack && !previewTrack) {
        await setNativeAudioMode('nursery')
        ;(await opening(() => withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack))).stop()
      }
      if (!audioTrack) (await opening(() => createLocalAudioTrack(audioOptions()))).stop()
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

  const previewCamera = (element: HTMLVideoElement): Promise<void> => serial(() => previewCameraNow(element))
  const stopCameraPreview = (): Promise<void> => serial(stopCameraPreviewNow)

  // Switch the live (and preview) tracks in place when a different camera or
  // microphone is chosen, or a virtual default is replaced by a real camera.
  // Nothing is sent while a live one restarts, and one that can't is gone: its
  // old capture has already been stopped. The other keeps running.
  const restartLive = async (live: LocalVideoTrack | LocalAudioTrack | null, restart: () => Promise<unknown>): Promise<void> => {
    if (live && live !== videoTrack && live !== audioTrack) return
    if (live) {
      publishing.value = false
      try {
        await opening(restart)
      } catch (cause) {
        const from = publishedTo ?? room
        if (live === videoTrack) videoTrack = null
        else audioTrack = null
        live.stop()
        await from?.localParticipant.unpublishTrack(live).catch(() => undefined)
        released()
        throw cause
      }
    }
    // Marks it as streaming again, or opens what an earlier failure closed.
    if (viewerCount.value === 0) return
    await syncPublishingNow()
    if (publishing.value) clearError()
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
        await opening(() => restart(preview)).catch(cause => { if (!live) throw cause })
      }
      await restartLive(live, () => restart(live!))
    })
  })
  watch(devices.microphoneId, () => {
    const live = audioTrack
    switched('microphone', () => restartLive(live, () => live!.restartTrack(audioOptions())))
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
    asking: readonly(asking),
    failed: computed(() => failed.value || interrupted.value),
    allowCapture,
    connect,
    disconnect,
    flipCamera,
    previewCamera,
    stopCameraPreview
  }
}

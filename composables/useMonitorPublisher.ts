import { onBeforeUnmount, readonly, ref, watch, type Ref } from 'vue'
import type { LocalAudioTrack, LocalVideoTrack, Room } from 'livekit-client'
import type { Settings } from '../types'
import type { MonitorConnectionState } from '../types/monitor'
import { getMediaToken, MonitorApiError } from '../utils/monitorApi'
import { uniqueDeviceCount } from '../utils/monitorIdentity'
import { setNativeAudioMode } from '../utils/nativeMonitorAudio'
import { parseNurseryNews } from '../utils/nurseryNews'
import { CAPTURE_TOPIC, encodeCapture, type CapturePermission, type CaptureReport } from '../utils/nurseryStatus'
import { capturePermission, rememberCapture } from '../utils/capturePermission'
import { useMonitorCredential } from './useMonitorCredential'
import { useMonitorDevices } from './useMonitorDevices'
import { useNurseryIdentity } from './useNurseryIdentity'

/** How often a waiting phone is told that the camera needs a tap here. */
export const WAITING_MS = 3_000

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
  // A parent is waiting, and they would not open for another reason.
  const failed = ref(false)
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
    capture.value = 'ready'
    failed.value = false
    rememberCapture(true)
  }
  const captureFailed = (cause: unknown): void => {
    failed.value = !isRefusal(cause) && viewerCount.value > 0
    if (!isRefusal(cause)) return
    capture.value = 'blocked'
    rememberCapture(false)
  }

  // Asks the browser, which never prompts. An answer from this page load (the
  // camera did open, or was refused) is worth more than the browser's.
  const checkCapture = async (): Promise<void> => {
    if (videoTrack || audioTrack || previewTrack) return
    const known = await capturePermission()
    if (capture.value === 'ask' || known === 'blocked') capture.value = known
  }

  // A parent waiting for a picture that needs a tap here must hear why. The
  // phone may still be connecting when the first one goes out, so it repeats
  // until the camera runs or nobody is waiting. Older phones ignore it.
  let waitingTimer: ReturnType<typeof setInterval> | null = null
  const report = (value: CaptureReport): void => {
    void room?.localParticipant.publishData(encodeCapture(value), { reliable: true, topic: CAPTURE_TOPIC }).catch(() => undefined)
  }
  const tellWaiting = (): void => {
    if (publishing.value || !room || viewerCount.value === 0) {
      if (waitingTimer) clearInterval(waitingTimer)
      waitingTimer = null
      if (publishing.value && viewerCount.value > 0) report('ready')
      return
    }
    if (failed.value) report('failed')
    else if (capture.value !== 'ready') report(capture.value)
  }
  watch([publishing, viewerCount], () => {
    if (!publishing.value && viewerCount.value > 0) waitingTimer ??= setInterval(tellWaiting, WAITING_MS)
    else tellWaiting()
  })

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
      captureFailed(cause)
      // Never leave a track open that may not have been published: the next
      // sync then captures and publishes afresh instead of skipping it.
      await stopPublishingNow()
      // Switched off (or the room replaced) mid-step: closing the room makes
      // the publish in flight fail, which is not an error worth showing.
      if (stillWantsPublishing(target)) throw cause
    }
  }

  const publishTo = async (target: Room): Promise<void> => {
    const { createLocalAudioTrack, createLocalVideoTrack, Track, TrackEvent, VideoPresets } = await liveKit()
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    // iOS: microphone capture needs the record-capable audio session.
    if (!videoTrack || !audioTrack) await setNativeAudioMode('nursery')
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    if (!videoTrack) {
      const created = await withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack)
      created.on(TrackEvent.Ended, () => restartEnded(created))
      videoTrack = created
      if (!stillWantsPublishing(target)) return stopPublishingNow()
      publishedTo = target
      await target.localParticipant.publishTrack(created, { source: Track.Source.Camera, simulcast: true })
      if (!stillWantsPublishing(target)) return stopPublishingNow()
    }
    if (!audioTrack) {
      const created = await createLocalAudioTrack(audioOptions())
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
    void syncPublishing().catch(cause => {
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
    if (!next.deviceId || next.deviceId !== previous.deviceId || next.place === previous.place) return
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
      previewTrack = await withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack)
      previewTrack.attach(element)

      // Confirm microphone permission during setup as well, then release it.
      const microphoneCheck = await createLocalAudioTrack(audioOptions())
      microphoneCheck.stop()
      captured()
      await devices.refresh()
      error.value = null
    } catch (cause) {
      captureFailed(cause)
      await stopCameraPreviewNow()
      error.value = cause instanceof Error ? cause.message : 'Camera or microphone permission was denied'
    }
  }

  const stopCameraPreviewNow = async (releaseSession = true): Promise<void> => {
    previewTrack?.detach()
    previewTrack?.stop()
    previewTrack = null
    previewElement = null
    if (releaseSession && !videoTrack && !audioTrack) await setNativeAudioMode('light')
  }

  // Opens both for a moment while someone is here to tap Allow, then closes
  // them. If a parent is already waiting, it starts the picture instead.
  const allowCapture = (): Promise<void> => serial(async () => {
    if (videoTrack && audioTrack) return
    try {
      const { createLocalAudioTrack, createLocalVideoTrack, VideoPresets } = await liveKit()
      if (!videoTrack && !previewTrack) {
        await setNativeAudioMode('nursery')
        ;(await withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack)).stop()
      }
      if (!audioTrack) (await createLocalAudioTrack(audioOptions())).stop()
      captured()
      error.value = null
      if (state.value === 'error' && room?.state === 'connected') state.value = 'connected'
      await devices.refresh()
    } catch (cause) {
      captureFailed(cause)
      error.value = cause instanceof Error ? cause.message : 'Camera or microphone permission was denied'
    }
    await syncPublishingNow()
  }).catch(cause => { error.value = cause instanceof Error ? cause.message : 'Camera or microphone could not start' })

  const previewCamera = (element: HTMLVideoElement): Promise<void> => serial(() => previewCameraNow(element))
  const stopCameraPreview = (): Promise<void> => serial(stopCameraPreviewNow)

  // Switch the live (and preview) tracks in place when a different camera or
  // microphone is chosen, or a virtual default is replaced by a real camera.
  watch(devices.cameraId, async () => {
    const { VideoPresets } = await liveKit()
    const resolution = VideoPresets.h720.resolution
    const live = videoTrack
    const preview = previewTrack
    await Promise.all([
      live && withFrameRateFallback(resolution, options => live.restartTrack(options)),
      preview && withFrameRateFallback(resolution, options => preview.restartTrack(options))
    ])
      .catch(cause => { error.value = cause instanceof Error ? cause.message : 'Could not switch camera' })
  })
  watch(devices.microphoneId, async () => {
    await audioTrack?.restartTrack(audioOptions())
      .catch(cause => { error.value = cause instanceof Error ? cause.message : 'Could not switch microphone' })
  })

  watch(() => settings.value.monitorEnabled, enabled => {
    if (enabled) void connect()
    else void disconnect()
  }, { immediate: true })

  // Permission can be taken away in the browser's settings while this is in
  // the background, and the camera may not survive the iPad being locked.
  const onVisible = (): void => {
    if (document.visibilityState === 'visible' && settings.value.monitorEnabled) void checkCapture()
  }
  void checkCapture()
  document.addEventListener('visibilitychange', onVisible)

  onBeforeUnmount(() => {
    disposed = true
    document.removeEventListener('visibilitychange', onVisible)
    if (waitingTimer) clearInterval(waitingTimer)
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
    failed: readonly(failed),
    allowCapture,
    connect,
    disconnect,
    flipCamera,
    previewCamera,
    stopCameraPreview
  }
}

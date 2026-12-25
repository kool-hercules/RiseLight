import { computed, onBeforeUnmount, readonly, ref, watch, type Ref } from 'vue'
import type { LocalAudioTrack, LocalVideoTrack, Room } from 'livekit-client'
import { Capacitor } from '@capacitor/core'
import type { Settings } from '../types'
import type { MonitorConnectionState } from '../types/monitor'
import { getMediaToken, MonitorApiError } from '../utils/monitorApi'
import { deviceIdFromIdentity, uniqueDeviceCount } from '../utils/monitorIdentity'
import { setNativeAudioMode } from '../utils/nativeMonitorAudio'
import { borrowForLiveKit, createNurseryCapture, type CaptureKind, type Copy } from '../utils/nurseryCapture'
import { useDirectStreams } from './useDirectStreams'
import { useMonitorCredential } from './useMonitorCredential'
import { useMonitorDevices } from './useMonitorDevices'

// How long the camera or microphone may take to open, for us or for LiveKit
// sending them again after a reconnect.
const OPEN_LIMIT_MS = 10_000

export const useMonitorPublisher = (settings: Readonly<Ref<Settings>>) => {
  const credentials = useMonitorCredential()
  const devices = useMonitorDevices()
  const state = ref<MonitorConnectionState>('disabled')
  const viewerCount = ref(0)
  const error = ref<string | null>(null)
  const cameraFacing = ref<'user' | 'environment'>('user')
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
  const capture = createNurseryCapture({
    open: kind => openDevice(kind),
    // iOS: microphone capture needs the record-capable audio session.
    opening: () => setNativeAudioMode('nursery'),
    allOff: () => {
      void serial(async () => {
        if (!capture.inUse() && !videoTrack && !audioTrack && !previewTrack) await setNativeAudioMode('light')
      })
    }
  })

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

  // `releaseSession` is false when a restart (flip, re-preview) is about to
  // capture again, so iOS doesn't flip the audio session back and forth.
  // `only`: the other device goes on (direct streaming alone).
  const stopPublishingNow = async (releaseSession = true, only?: CaptureKind): Promise<void> => {
    // Stop the hardware first: an unpublish can be slow, and the camera and
    // microphone must not stay on while it runs.
    const from = publishedTo ?? room
    const video = only === 'audio' ? null : videoTrack
    const audio = only === 'video' ? null : audioTrack
    if (video || !only) videoTrack = null
    if (audio || !only) audioTrack = null
    if (!videoTrack && !audioTrack) publishedTo = null
    video?.stop()
    audio?.stop()
    for (const track of [video, audio]) {
      if (!from || !track) continue
      if (from.state === 'reconnecting') {
        // LiveKit is about to publish this track again. Unpublishing it now
        // would wait 15 s on the connection being closed, then make LiveKit
        // drop the new one and start over. Leave for a fresh room instead.
        if (from === room) void connect()
        break
      }
      await from.localParticipant.unpublishTrack(track).catch(() => undefined)
    }
    if (releaseSession && !videoTrack && !audioTrack && !previewTrack && !capture.inUse()) await setNativeAudioMode('light')
  }

  // LiveKit reopens the camera and microphone to publish them again after a full
  // reconnect. One that was stopped here meanwhile must not come back on.
  const keepStopped = (track: LocalVideoTrack | LocalAudioTrack): void => {
    if (track !== videoTrack && track !== audioTrack) track.stop()
  }

  // Every camera and microphone that is sent anywhere is opened here.
  const openDevice = async (kind: CaptureKind): Promise<LocalVideoTrack | LocalAudioTrack> => {
    const { createLocalAudioTrack, createLocalVideoTrack, VideoPresets } = await liveKit()
    return openInTime<LocalVideoTrack | LocalAudioTrack>(kind, kind === 'video'
      ? withFrameRateFallback(VideoPresets.h720.resolution, createLocalVideoTrack)
      : createLocalAudioTrack(audioOptions()))
  }
  // For LiveKit to send: a copy while phones may be sent the same one directly.
  const openForLiveKit = async (kind: CaptureKind): Promise<LocalVideoTrack | LocalAudioTrack> => {
    if (!direct) return openDevice(kind)
    const created: LocalVideoTrack | LocalAudioTrack = await borrowForLiveKit(capture, kind, () => restartEnded(created))
    return created
  }

  // Requests for the camera or microphone that got no answer in time: a prompt
  // nobody has tapped, or a device that hangs.
  const unanswered = new Map<Promise<unknown>, CaptureKind>()
  const openInTime = <T extends { stop(): void }>(kind: CaptureKind, opening: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let late = false
      const limit = setTimeout(() => {
        late = true
        unanswered.set(opening, kind)
        reject(new Error('The camera or microphone did not open'))
      }, OPEN_LIMIT_MS)
      opening.then(track => {
        clearTimeout(limit)
        if (!late) return resolve(track)
        // Nobody is waiting for this one any more, but it does open now.
        track.stop()
        unanswered.delete(opening)
        tryCapture()
      }, cause => {
        clearTimeout(limit)
        if (!late) return reject(cause)
        unanswered.delete(opening)
        // A later request may have worked meanwhile.
        if (direct ? !(kind === 'video' ? videoTrack : audioTrack) : !(videoTrack && audioTrack)) {
          if (direct && kind === 'video' && audioTrack) cameraFailed(cause)
          else attemptFailed(cause)
        }
      })
    })

  // Asking again can't put a prompt on the screen. The apps ask the system,
  // which prompts once.
  const canAskQuietly = async (names = ['camera', 'microphone']): Promise<boolean> => {
    if (Capacitor.isNativePlatform()) return true
    try {
      const answers = await Promise.all(names.map(name =>
        navigator.permissions.query({ name: name as PermissionName })))
      return answers.every(answer => answer.state === 'granted')
    } catch {
      return false
    }
  }

  /** The same for one device. A prompt still open for the other must not hold it up. */
  const mayOpen = async (kind: CaptureKind): Promise<boolean> =>
    ![...unanswered.values()].includes(kind) || await canAskQuietly([kind === 'video' ? 'camera' : 'microphone'])

  // Nobody is there at night to try a busy camera or microphone again. After a
  // refusal, or while a prompt waits, only a parent joining asks again.
  const tryCapture = (): void => {
    if (viewerCount.value > 0 && !(videoTrack && audioTrack)) updateViewers()
  }
  let captureFailures = 0
  let captureTimer: ReturnType<typeof setTimeout> | null = null
  const retryCapture = async (cause: unknown, names?: string[]): Promise<void> => {
    const refused = ['NotAllowedError', 'SecurityError'].includes(String((cause as { name?: unknown } | null | undefined)?.name))
    if ((refused || unanswered.size > 0) && !await canAskQuietly(names)) return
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
    streams.captureWorks(false)
    void retryCapture(cause)
  }
  // The room is still heard, so monitoring goes on; only the picture is missing.
  const cameraFailed = (cause: unknown, target = room): void => {
    if (!target || !stillWantsPublishing(target)) return
    error.value = `Sound only: ${cause instanceof Error ? cause.message : 'the camera could not start'}`
    void retryCapture(cause, ['camera'])
  }
  const soundWorks = (): void => {
    if (state.value === 'error') state.value = 'connected'
    streams.captureWorks(true)
  }
  // Every attempt that leaves both of them sending ends here.
  const attemptSucceeded = (): void => {
    soundWorks()
    error.value = null
    captureFailures = 0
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
    if (direct) return publishApart(target)
    const { Track, TrackEvent } = await liveKit()
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    if (unanswered.size > 0 && !await canAskQuietly()) throw new Error('The camera or microphone is waiting for permission')
    // iOS: microphone capture needs the record-capable audio session.
    if (!videoTrack || !audioTrack) await setNativeAudioMode('nursery')
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    if (!videoTrack) {
      const created = await openForLiveKit('video') as LocalVideoTrack
      created.on(TrackEvent.Ended, () => restartEnded(created))
      created.on(TrackEvent.Restarted, () => keepStopped(created))
      videoTrack = created
      if (!stillWantsPublishing(target)) return stopPublishingNow()
      publishedTo = target
      await target.localParticipant.publishTrack(created, { source: Track.Source.Camera, simulcast: true })
      if (!stillWantsPublishing(target)) return stopPublishingNow()
    }
    if (!audioTrack) {
      const created = await openForLiveKit('audio') as LocalAudioTrack
      created.on(TrackEvent.Ended, () => restartEnded(created))
      created.on(TrackEvent.Restarted, () => keepStopped(created))
      audioTrack = created
      if (!stillWantsPublishing(target)) return stopPublishingNow()
      publishedTo = target
      // No Opus DTX: it swaps whatever its voice detector calls silence for
      // comfort noise, and quiet stirring in a dark nursery is exactly that.
      await target.localParticipant.publishTrack(created, { source: Track.Source.Microphone, dtx: false })
      if (!stillWantsPublishing(target)) return stopPublishingNow()
    }
    attemptSucceeded()
    void devices.refresh()
  }

  // The same with direct streaming on, but trouble with the camera never costs
  // the sound: the microphone comes first, and each is opened, sent, closed and
  // tried again by itself.
  const publishApart = async (target: Room): Promise<void> => {
    const { Track, TrackEvent } = await liveKit()
    const send = async (kind: CaptureKind): Promise<void> => {
      if (kind === 'video' ? videoTrack : audioTrack) return
      if (!await mayOpen(kind)) throw new Error(`The ${kind === 'video' ? 'camera' : 'microphone'} is waiting for permission`)
      await setNativeAudioMode('nursery')
      if (!stillWantsPublishing(target)) return
      const created = await openForLiveKit(kind)
      created.on(TrackEvent.Ended, () => restartEnded(created))
      created.on(TrackEvent.Restarted, () => keepStopped(created))
      if (kind === 'video') videoTrack = created as LocalVideoTrack
      else audioTrack = created as LocalAudioTrack
      if (!stillWantsPublishing(target)) return
      publishedTo = target
      await target.localParticipant.publishTrack(created, kind === 'video'
        ? { source: Track.Source.Camera, simulcast: true }
        : { source: Track.Source.Microphone, dtx: false })
    }
    // Without the microphone nothing is monitored: syncPublishing says so.
    await send('audio')
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    try {
      await send('video')
    } catch (cause) {
      await stopPublishingNow(false, 'video')
      if (!stillWantsPublishing(target)) return stopPublishingNow()
      soundWorks()
      return cameraFailed(cause, target)
    }
    if (!stillWantsPublishing(target)) return stopPublishingNow()
    attemptSucceeded()
    void devices.refresh()
  }

  // The system ended a live capture (an iOS media-services reset, the camera
  // or mic taken by another app): republish fresh tracks.
  const restartEnded = (ended: LocalVideoTrack | LocalAudioTrack): void => {
    void serial(async () => {
      if (ended !== videoTrack && ended !== audioTrack) return
      await stopPublishingNow(false, direct ? (ended === videoTrack ? 'video' : 'audio') : undefined)
      await syncPublishingNow()
    }).catch(cause => {
      error.value = cause instanceof Error ? cause.message : 'Camera or microphone could not restart'
    })
  }

  // The same camera and microphone for a phone on the home Wi-Fi, opened the
  // same way and under the same permission rules. If the microphone won't open,
  // that phone goes to LiveKit, and publishApart above says why and tries again.
  const wantsDirect = (): boolean => !disposed && settings.value.monitorEnabled
  const openForDirect = async (kind: CaptureKind, gone: () => void): Promise<Copy> => {
    if (!await mayOpen(kind)) throw new Error('The camera or microphone is waiting for permission')
    if (!wantsDirect()) throw new Error('Monitoring is off')
    const copy = await capture.borrow(kind, gone)
    if (wantsDirect()) return copy
    copy.giveBack()
    throw new Error('Monitoring is off')
  }
  const streams = useDirectStreams({
    wanted: wantsDirect,
    openMedia: openForDirect,
    mayAskAgain: kind => canAskQuietly([kind === 'video' ? 'camera' : 'microphone']),
    inLiveKit: () => room?.state === 'connected'
  })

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
    streams.stop()
    // Whoever still has a copy, or is about to get one.
    capture.closeAll()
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
      direct = media.direct === true
      if (direct && media.nursery) streams.start(credential, media.nursery.id)
      else {
        streams.stop()
        // Switched off for this family: LiveKit opens its own from here on.
        capture.closeAll()
      }
      const opened = new Room({ adaptiveStream: true, dynacast: true })
      nextRoom = opened
      room = opened
      // Events from a room that has been replaced or closed are ignored: the
      // room in use owns the state, the viewer count and the tracks.
      const own = <A extends unknown[]>(handler: (...args: A) => void) => (...args: A): void => {
        if (room === opened) handler(...args)
      }
      opened.on(RoomEvent.ParticipantConnected, own(() => { updateViewers(); streams.online() }))
      opened.on(RoomEvent.ParticipantDisconnected, own(updateViewers))
      opened.on(RoomEvent.Reconnecting, own(() => { state.value = 'reconnecting'; streams.recheck() }))
      // From the moment LiveKit starts sending the tracks again it waits for the
      // camera and microphone without a limit, and says nothing meanwhile.
      let resending: ReturnType<typeof setTimeout> | undefined
      opened.on(RoomEvent.LocalTrackUnpublished, own(() => {
        if (opened.state !== 'reconnecting') return
        resending ??= setTimeout(own(() => { void connect() }), OPEN_LIMIT_MS)
      }))
      opened.on(RoomEvent.ConnectionStateChanged, connection => {
        if (connection === 'reconnecting') return
        clearTimeout(resending)
        resending = undefined
      })
      opened.on(RoomEvent.Reconnected, own(() => { state.value = 'connected'; reconnectAttempt = 0; updateViewers(); streams.online() }))
      opened.on(RoomEvent.Disconnected, own(reason => {
        room = null
        viewerCount.value = 0
        void stopPublishing()
        streams.recheck()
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
      streams.online()
      updateViewers()
    } catch (cause) {
      // Overtaken while failing: the newer attempt (or the switch-off) owns
      // the state now, so neither report this failure nor retry it.
      if (!current()) return abandon()
      error.value = cause instanceof Error ? cause.message : 'Monitor could not connect'
      // A revoked or unknown device will never succeed; stop retrying.
      if (cause instanceof MonitorApiError && (cause.status === 401 || cause.status === 403)) {
        streams.stop()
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
      // Direct phones are sent the new one too.
      capture.renew('video')
      // While LiveKit reconnects no parent is listed, but it would send the old camera.
      if (viewerCount.value > 0 || videoTrack) {
        await stopPublishingNow(false, direct ? 'video' : undefined)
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
      await devices.refresh()
      error.value = null
    } catch (cause) {
      await stopCameraPreviewNow()
      error.value = cause instanceof Error ? cause.message : 'Camera or microphone permission was denied'
    }
  }

  const stopCameraPreviewNow = async (releaseSession = true): Promise<void> => {
    previewTrack?.detach()
    previewTrack?.stop()
    previewTrack = null
    previewElement = null
    if (releaseSession && !videoTrack && !audioTrack && !capture.inUse()) await setNativeAudioMode('light')
  }

  const previewCamera = (element: HTMLVideoElement): Promise<void> => serial(() => previewCameraNow(element))
  const stopCameraPreview = (): Promise<void> => serial(stopCameraPreviewNow)

  // Switch the live (and preview) tracks in place when a different camera or
  // microphone is chosen, or a virtual default is replaced by a real camera.
  // A shared one is closed for everyone, and each sender opens the new one.
  watch(devices.cameraId, async () => {
    if (direct) capture.renew('video')
    const { VideoPresets } = await liveKit()
    const resolution = VideoPresets.h720.resolution
    const live = videoTrack
    const preview = previewTrack
    await Promise.all([
      live && !direct && withFrameRateFallback(resolution, options => live.restartTrack(options)),
      preview && withFrameRateFallback(resolution, options => preview.restartTrack(options))
    ])
      .catch(cause => { error.value = cause instanceof Error ? cause.message : 'Could not switch camera' })
  })
  watch(devices.microphoneId, async () => {
    if (direct) return capture.renew('audio')
    await audioTrack?.restartTrack(audioOptions())
      .catch(cause => { error.value = cause instanceof Error ? cause.message : 'Could not switch microphone' })
  })

  watch(() => settings.value.monitorEnabled, enabled => {
    if (enabled) void connect()
    else void disconnect()
  }, { immediate: true })

  onBeforeUnmount(() => {
    disposed = true
    void stopCameraPreview()
    void disconnect()
  })

  // Everyone watching, once each: a phone changing paths is briefly on both.
  const watching = computed(() => {
    const direct = streams.phones.value
    if (!direct.length) return viewerCount.value
    const inRoom = new Set(viewerCount.value && room ? Array.from(room.remoteParticipants.keys(), deviceIdFromIdentity) : [])
    return viewerCount.value + direct.filter(device => !inRoom.has(device)).length
  })

  return {
    state: readonly(state),
    viewerCount: watching,
    error: readonly(error),
    cameraFacing: readonly(cameraFacing),
    isPublishing: computed(() => Boolean(videoTrack || audioTrack) || streams.phones.value.length > 0),
    connect,
    disconnect,
    flipCamera,
    previewCamera,
    stopCameraPreview
  }
}

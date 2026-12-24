import { computed, onBeforeUnmount, readonly, ref, watch } from 'vue'
import {
  DisconnectReason,
  RemoteAudioTrack,
  RemoteTrack,
  RemoteTrackPublication,
  RemoteVideoTrack,
  Room,
  RoomEvent,
  Track
} from 'livekit-client'
import type { PluginListenerHandle } from '@capacitor/core'
import { NURSERY_NOT_FOUND, type MonitorConnectionState } from '../types/monitor'
import { getMediaToken, monitorApiBase, MonitorApiError } from '../utils/monitorApi'
import { MonitorAudio, usesNativeMonitorAudio, type NativeMonitorAudioStatus } from '../utils/nativeMonitorAudio'
import { parseNurseryNews } from '../utils/nurseryNews'
import { CAPTURE_TOPIC, decodeCapture, type CaptureReport } from '../utils/nurseryStatus'
import { getBrowserStorage } from '../utils/safeStorage'
import {
  createListenContext,
  createListenGraph,
  setPlaybackAudioSession,
  nativeBoostGain,
  readListenBoost,
  writeListenBoost,
  type ListenBoost,
  type ListenGraph
} from '../utils/listenBoost'
import { useMonitorCredential } from './useMonitorCredential'
import { readNurseryChoice, readRemovedNursery, useNurseries, writeNurseryChoice, writeRemovedNursery, type NurseryChoice } from './useNurseries'

const ACCESS_REMOVED = 'This device no longer has access to the monitor'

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

/** Three of the nursery's repeats (WAITING_MS). */
const CAPTURE_REPORT_LASTS_MS = 10_000

export const useMonitorViewer = () => {
  const credentials = useMonitorCredential()
  const nurseries = useNurseries()
  const state = ref<MonitorConnectionState>('disabled')
  const connectionError = ref<string | null>(null)
  const muted = ref(false)
  const audioBlocked = ref(false)
  const videoAvailable = ref(false)
  // iOS: audio plays natively (keeps going locked); this view only shows video.
  const nativeAudio = usesNativeMonitorAudio()
  const nativeStatus = ref<NativeMonitorAudioStatus | null>(null)
  const nativeError = ref<string | null>(null)
  // iOS: keep playing with the app in the background or the phone locked.
  const backgroundSound = ref(readBackgroundSound())
  // How much louder than the nursery sends. Web: Web Audio gain + leveller +
  // limiter. iOS: native track gain with a clip guard.
  const listenBoost = ref<ListenBoost>(readListenBoost())
  // The room this viewer is for: `target` is what the parent chose (null: the
  // device's home nursery) and `live` is the room the server says the current
  // connection opened. Labels go by `live`, so they can't name a room that
  // isn't the one playing.
  const target = ref<NurseryChoice | null>(null)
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
  /** The browser is getting sound from the nursery. On iOS the app plays it instead. */
  const audioAvailable = ref(false)
  let nativeListener: Promise<PluginListenerHandle> | null = null
  // Started once per visit; after that only the Listen button restarts it, so
  // a stop from native (revocation, teardown) is not undone by the video
  // connection's own retries.
  let nativeStarted = false
  // Set by a switch: the next native start begins unmuted. Unmuting before that
  // start would let the old room be heard for a moment.
  let nativeUnmute = false
  // Bumped by every native start and stop, so a start still waiting on the
  // Background sound call never lands after a stop (leaving, unmount).
  let nativeAttempt = 0
  // Bumped by every connect, disconnect and revocation, so a request still in
  // flight from an earlier attempt can never overwrite a later state.
  let connectAttempt = 0
  let room: Room | null = null
  let videoElement: HTMLVideoElement | null = null
  let audioElement: HTMLAudioElement | null = null
  let videoTrack: RemoteVideoTrack | null = null
  let audioTrack: RemoteAudioTrack | null = null
  // Web only: the boost graph the nursery's audio plays through, when Web
  // Audio is available. Without it the <audio> element plays at volume 1.
  let listenContext: AudioContext | null = null
  let listenGraph: ListenGraph | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0
  let disposed = false

  const attachTrack = (track: RemoteTrack): void => {
    if (track.kind === Track.Kind.Video) {
      videoTrack = track as RemoteVideoTrack
      videoAvailable.value = true
      if (videoElement) videoTrack.attach(videoElement)
    } else if (track.kind === Track.Kind.Audio) {
      audioTrack = track as RemoteAudioTrack
      audioAvailable.value = true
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
    audioElement.muted = listenGraph ? true : muted.value
    audioElement.volume = listenGraph ? 0 : 1
  }
  // LiveKit's startAudio (on Listen, and on its own when an iOS page becomes
  // visible again) unmutes every attached element. With the graph playing
  // that would double the sound; without it, it would undo Mute. Put the
  // element back either way. Setting the same values fires no further event.
  const onElementVolumeChange = (): void => {
    applyElementOutput()
  }

  const syncListenContextState = (): void => {
    if (!listenContext || !listenGraph) return
    // iOS suspends or interrupts the context (a call, Siri, autoplay rules):
    // show Listen so a tap can resume it.
    audioBlocked.value = listenContext.state !== 'running'
  }

  // Routes the nursery's audio through the boost graph. The element stays
  // attached and muted: Chrome only feeds a remote WebRTC stream into Web
  // Audio while an element consumes it. Any failure leaves the element
  // playing on its own, as before.
  const connectListenGraph = (): void => {
    disconnectListenGraph()
    if (!audioTrack) return
    try {
      listenContext ??= createListenContext()
      if (!listenContext) return
      listenContext.onstatechange = syncListenContextState
      listenGraph = createListenGraph(
        listenContext,
        new MediaStream([audioTrack.mediaStreamTrack]),
        listenBoost.value,
        muted.value
      )
    } catch {
      listenGraph = null
      if (listenContext) listenContext.onstatechange = null
      return
    }
    void listenContext.resume().catch(() => undefined).finally(syncListenContextState)
  }

  const disconnectListenGraph = (): void => {
    listenGraph?.disconnect()
    listenGraph = null
  }

  const detachTrack = (track: RemoteTrack): void => {
    track.detach()
    if (track === videoTrack) {
      videoTrack = null
      videoAvailable.value = false
    }
    if (track === audioTrack) {
      audioAvailable.value = false
      audioTrack = null
      disconnectListenGraph()
    }
  }

  const stopNativeAudio = (): void => {
    nativeAttempt++
    if (nativeAudio) void MonitorAudio.stop().catch(() => undefined)
  }

  // A revoked or unknown device will never succeed; stop everything, no retries.
  const accessRemoved = (): void => {
    connectAttempt++
    const refused = credentials.credential.value?.deviceId
    if (refused) refusedDeviceIds.add(refused)
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    room?.disconnect()
    room = null
    videoAvailable.value = false
    audioAvailable.value = false
    stopNativeAudio()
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
    writeRemovedNursery(credential.deviceId, removedNursery.value.name)
    void nurseries.refresh(credential).catch(() => undefined)
  }

  // Native finds out for itself and posts the notification a locked phone needs,
  // so it is asked to look again, not told to stop. It leaves the room to ask.
  const recheckNativeAudio = (): void => {
    if (!nativeAudio || !nativeStarted) return
    try {
      void MonitorAudio.recheck().catch(stopNativeAudio)
    } catch {
      stopNativeAudio()
    }
  }

  const applyNativeStatus = (status: NativeMonitorAudioStatus): void => {
    nativeStatus.value = status
    muted.value = status.muted
    if (status.accessRemoved && state.value !== 'error') accessRemoved()
    // Not a late word about a room that has been switched away from.
    if (status.nurseryRemoved && !removedNursery.value && state.value !== 'disabled' &&
      (status.nurseryId ?? null) === (target.value?.id ?? live.value?.id ?? null)) {
      nurseryRemoved(status.nurseryName ?? null)
    }
  }

  // Never lets a boost failure (or a plugin without the method) stop audio.
  const sendNativeBoost = (boost: ListenBoost): Promise<void> => {
    try {
      return MonitorAudio.setBoost({ gain: nativeBoostGain(boost) }).catch(() => undefined)
    } catch {
      return Promise.resolve()
    }
  }

  const isRefused = (deviceId: string | undefined): boolean => Boolean(deviceId && refusedDeviceIds.has(deviceId))

  const startNativeAudio = async (credential: { deviceId: string; secret: string }): Promise<void> => {
    if (!nativeAudio || disposed || isRefused(credential.deviceId)) return
    nativeStarted = true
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
      sendNativeBoost(listenBoost.value)
    ])
    // Stopped, left, unmounted, refused or re-paired while that was in flight:
    // starting now would play with nothing left to stop it.
    if (current !== nativeAttempt || disposed || isRefused(credential.deviceId) ||
      credentials.credential.value?.deviceId !== credential.deviceId) return
    try {
      applyNativeStatus(await MonitorAudio.start({
        apiBase: monitorApiBase(),
        deviceId: credential.deviceId,
        secret: credential.secret,
        nurseryId: chosen,
        nurseryName: alertName.value ?? undefined,
        muted: nativeUnmute ? false : undefined
      }))
      if (current === nativeAttempt) nativeUnmute = false
    } catch (cause) {
      // A session for the room before a switch may still be playing: silence
      // it rather than leave the wrong room's sound under this one's name.
      if (current === nativeAttempt) void MonitorAudio.stop().catch(() => undefined)
      // Show the failure (and the Listen button to retry) instead of leaving
      // the parent watching silent video.
      nativeStarted = false
      nativeStatus.value = { state: 'stopped', muted: muted.value, nurseryPresent: false, alerting: false, accessRemoved: false }
      nativeError.value = cause instanceof Error ? cause.message : 'Nursery audio could not start'
    }
  }

  const nurseryId = computed(() => removedNursery.value ? null : live.value?.id ?? target.value?.id ?? nurseries.list.value?.homeNurseryId ?? null)
  // The list is fresher than the connection after a rename.
  const nurseryName = computed(() => removedNursery.value ? removedNursery.value.name :
    nurseries.list.value?.nurseries.find(item => item.id === nurseryId.value)?.displayName ??
    live.value?.displayName ?? target.value?.displayName ?? null)
  // Families with one nursery never see room names.
  const severalNurseries = computed(() => Math.max(nurseryCount.value, nurseries.list.value?.nurseries.length ?? 0) > 1)
  const error = computed(() => {
    if (!removedNursery.value) return connectionError.value
    const others = nurseries.list.value?.nurseries.length
    return `${removedNursery.value.name ?? 'This nursery'} was removed, so this phone is not monitoring it.${
      others ? ' Choose another room.' : others === 0 ? ' You have no nursery to watch. Ask the family for a new invitation.' : ''}`
  })
  /** The room's name for native alerts, only when there is more than one to tell apart. */
  const alertName = computed(() => severalNurseries.value ? nurseryName.value : null)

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
    if (!list || !id || !['connected', 'reconnecting'].includes(state.value)) return
    if (!list.nurseries.some(nursery => nursery.id === id)) void connect()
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

  // Leaves the room at once and lets go of its tracks, so nothing from it can
  // be seen or heard afterwards, whatever its connection does next.
  const closeRoom = (): void => {
    connectAttempt++
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    const closing = room
    room = null
    videoTrack?.detach()
    audioTrack?.detach()
    videoTrack = null
    audioTrack = null
    disconnectListenGraph()
    // No last frame of the old room behind the new one's name.
    if (videoElement) videoElement.srcObject = null
    videoAvailable.value = false
    audioAvailable.value = false
    heardCapture(null)
    live.value = null
    closing?.disconnect()
  }

  const disconnect = (): void => {
    closeRoom()
    state.value = 'disabled'
    stopNativeAudio()
  }

  /**
   * Moves video and audio (native too, locked phone included) to another room.
   * The old room goes silent immediately and is never a fallback: if the new
   * one can't be reached this keeps trying it, and says so.
   */
  const switchNursery = async (next: NurseryChoice): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential || credential.role === 'monitor' || disposed || isRefused(credential.deviceId)) return
    const current = target.value?.id ?? live.value?.id
    writeNurseryChoice(credential.deviceId, next)
    if (current === next.id && !nurseryUnavailable.value) {
      // Already on it, perhaps only as the home nursery. Now that the parent
      // chose it, native must alarm if it never sends sound.
      target.value = { id: next.id, displayName: next.displayName }
      if (nativeAudio) void startNativeAudio(credential)
      return
    }
    closeRoom()
    target.value = { id: next.id, displayName: next.displayName }
    nurseryUnavailable.value = false
    removedNursery.value = null
    connectionError.value = null
    audioBlocked.value = false
    attempt = 0
    // Choosing a room is choosing to hear it. Mute carried over from the last
    // one would make a crying baby look like a quiet room.
    if (nativeAudio) {
      muted.value = false
      nativeUnmute = true
    } else {
      setMuted(false)
    }
    nativeStarted = false
    nativeStatus.value = null
    await connect()
  }

  // Forget this family so the device can pair with another. Refused device IDs
  // stay refused: a new pairing issues a new device ID.
  const leave = async (): Promise<void> => {
    const wasWatching = state.value !== 'disabled'
    disconnect()
    if (nativeAudio) await MonitorAudio.stop().catch(() => undefined)
    try {
      await credentials.clear()
    } catch (cause) {
      // The secret is still stored, so this device is still in the family:
      // go back to watching (native audio included) if it was, and let the
      // caller say that leaving failed.
      nativeStarted = false
      nativeStatus.value = null
      nativeError.value = null
      if (wasWatching) void connect()
      throw cause
    }
    state.value = 'disabled'
    connectionError.value = null
    videoAvailable.value = false
    audioAvailable.value = false
    audioBlocked.value = false
    muted.value = false
    nativeStatus.value = null
    nativeError.value = null
    nativeStarted = false
    attempt = 0
    nativeUnmute = false
    target.value = null
    nurseryCount.value = 1
    nurseryUnavailable.value = false
    removedNursery.value = null
    nurseries.forget()
  }

  const syncVideoSubscription = (): void => {
    const subscribe = document.visibilityState === 'visible'
    for (const participant of room?.remoteParticipants.values() ?? []) {
      for (const publication of participant.trackPublications.values()) {
        if (publication.kind === Track.Kind.Video) {
          void (publication as RemoteTrackPublication).setSubscribed(subscribe)
        }
      }
    }
  }

  // With native audio the room is joined without auto-subscribe, so the
  // nursery's microphone is never played twice (or echoed) by the web view.
  const subscribeToVideo = (publication: RemoteTrackPublication): void => {
    if (publication.kind === Track.Kind.Video && document.visibilityState === 'visible') {
      void publication.setSubscribed(true)
    }
  }

  const connect = async (): Promise<void> => {
    await credentials.load()
    const credential = credentials.credential.value
    if (!credential || credential.role === 'monitor' || disposed) return
    if (isRefused(credential.deviceId)) {
      if (state.value !== 'error') accessRemoved()
      return
    }
    target.value ??= readNurseryChoice(credential.deviceId)
    if (!target.value) {
      const removed = removedNursery.value ?? readRemovedNursery(credential.deviceId)
      if (removed) return nurseryRemoved(removed.name)
    }
    const wanted = target.value?.id
    const current = ++connectAttempt
    const stale = (): boolean => current !== connectAttempt || disposed
    room?.disconnect()
    room = null
    heardCapture(null)
    state.value = 'connecting'
    connectionError.value = null
    if (nativeAudio && !nativeStarted) void startNativeAudio(credential)
    let nextRoom: Room | null = null
    try {
      const media = await (wanted ? getMediaToken(credential, 'video', wanted) : getMediaToken(credential, 'video'))
      if (stale()) return
      // A server that ignores the choice (rolled back to before nurseries)
      // would hand out the home room: never show that under this one's name.
      if (wanted && media.nursery?.id !== wanted) throw new Error('Could not open that room')
      live.value = media.nursery ?? null
      nurseryCount.value = media.nurseryCount ?? 1
      nurseryUnavailable.value = false
      nextRoom = new Room({ adaptiveStream: true })
      room = nextRoom
      const joined = nextRoom
      // Late events from a room that has been left are ignored, or a track
      // still arriving from it would play over the room switched to.
      const own = <A extends unknown[]>(handler: (...args: A) => void) => (...args: A): void => {
        if (room === joined) handler(...args)
      }
      if (nativeAudio) nextRoom.on(RoomEvent.TrackPublished, own(publication => subscribeToVideo(publication)))
      nextRoom.on(RoomEvent.TrackSubscribed, own((track, publication) => {
        // Native owns audio on iOS; never play a web audio track there.
        if (nativeAudio && track.kind === Track.Kind.Audio) {
          void publication.setSubscribed(false)
          return
        }
        attachTrack(track)
      }))
      nextRoom.on(RoomEvent.TrackUnsubscribed, track => detachTrack(track))
      nextRoom.on(RoomEvent.DataReceived, own((payload, _participant, _kind, topic) => {
        // Only a nursery device may send data (media-token.ts).
        if (topic === CAPTURE_TOPIC) heardCapture(decodeCapture(payload))
      }))
      // It may be the nursery that left, and what it said with it. One still
      // here says it again within seconds.
      nextRoom.on(RoomEvent.ParticipantDisconnected, own(() => heardCapture(null)))
      nextRoom.on(RoomEvent.RoomMetadataChanged, own(metadata => {
        const news = parseNurseryNews(metadata)
        if (!news || !live.value || news.displayName === live.value.displayName) return
        live.value = { ...live.value, displayName: news.displayName }
        recheckRoom()
      }))
      nextRoom.on(RoomEvent.Reconnecting, own(() => { state.value = 'reconnecting' }))
      nextRoom.on(RoomEvent.Reconnected, own(() => { state.value = 'connected'; attempt = 0; recheckRoom() }))
      nextRoom.on(RoomEvent.Disconnected, own(reason => {
        videoAvailable.value = false
        audioAvailable.value = false
        if (reason !== DisconnectReason.CLIENT_INITIATED) scheduleRetry()
      }))
      await nextRoom.connect(media.wsUrl, media.token, { autoSubscribe: !nativeAudio })
      if (stale()) {
        nextRoom.disconnect()
        return
      }
      if (nativeAudio) {
        for (const participant of nextRoom.remoteParticipants.values()) {
          for (const publication of participant.trackPublications.values()) subscribeToVideo(publication)
        }
      }
      attempt = 0
      state.value = 'connected'
      recheckRoom()
    } catch (cause) {
      const refused = cause instanceof MonitorApiError && (cause.status === 401 || cause.status === 403)
      // A refusal for the credential still in use counts even when a newer
      // attempt superseded this one; an old credential's refusal does not.
      if (refused && credentials.credential.value?.deviceId === credential.deviceId) {
        nextRoom?.disconnect()
        accessRemoved()
        return
      }
      if (stale()) {
        nextRoom?.disconnect()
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
    if (videoElement && videoTrack) videoTrack.detach(videoElement)
    videoElement = element
    if (videoElement && videoTrack) videoTrack.attach(videoElement)
  }

  const setAudioElement = (element: HTMLAudioElement | null): void => {
    if (element === audioElement) return
    if (audioElement && audioTrack) audioTrack.detach(audioElement)
    audioElement?.removeEventListener('volumechange', onElementVolumeChange)
    audioElement = element
    audioElement?.addEventListener('volumechange', onElementVolumeChange)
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

  const setListenBoost = (boost: ListenBoost): void => {
    listenBoost.value = boost
    writeListenBoost(boost)
    if (nativeAudio) {
      void sendNativeBoost(boost)
      return
    }
    listenGraph?.setBoost(boost)
  }

  const setBackgroundSound = (enabled: boolean): void => {
    backgroundSound.value = enabled
    writeBackgroundSound(enabled)
    if (nativeAudio) void MonitorAudio.setBackgroundAudio({ enabled }).catch(() => undefined)
  }

  const setMuted = (value: boolean): void => {
    muted.value = value
    if (nativeAudio) {
      void MonitorAudio.setMuted({ muted: value }).catch(() => undefined)
      return
    }
    if (listenGraph) {
      listenGraph.setMuted(value)
      return
    }
    if (audioElement) audioElement.muted = value
  }

  const enableAudio = async (): Promise<void> => {
    if (nativeAudio) {
      const credential = credentials.credential.value
      if (removedNursery.value) return
      if (credential && credential.role !== 'monitor') await startNativeAudio(credential)
      return
    }
    // A tap is the user gesture iOS needs to start (or restart) Web Audio, so
    // resume before any await, while the gesture still counts.
    const resuming = listenGraph && listenContext ? listenContext.resume().catch(() => undefined) : null
    await room?.startAudio()
    if (audioElement) await audioElement.play()
    applyElementOutput()
    if (resuming) {
      await resuming
      syncListenContextState()
      return
    }
    audioBlocked.value = false
  }

  const handleVisibility = (): void => syncVideoSubscription()
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleVisibility)
  onBeforeUnmount(() => {
    disposed = true
    document.removeEventListener('visibilitychange', handleVisibility)
    disconnect()
    if (listenContext) {
      listenContext.onstatechange = null
      void listenContext.close().catch(() => undefined)
      listenContext = null
    }
    if (!nativeAudio) setPlaybackAudioSession(false)
    audioElement?.removeEventListener('volumechange', onElementVolumeChange)
    void nativeListener?.then(handle => handle.remove()).catch(() => undefined)
  })

  return {
    nurseryCapture: readonly(nurseryCapture),
    audioAvailable: readonly(audioAvailable),
    credential: credentials.credential,
    credentialReady: credentials.ready,
    state: readonly(state),
    error,
    muted: readonly(muted),
    audioBlocked: readonly(audioBlocked),
    videoAvailable: readonly(videoAvailable),
    nativeAudio,
    nativeStatus: readonly(nativeStatus),
    /** Why native audio failed to start, if it did. */
    nativeError: readonly(nativeError),
    /** Native audio exists but is not playing (it stopped, or failed to start). */
    nativeAudioStopped: computed(() => nativeAudio && state.value !== 'error' && nativeStatus.value?.state === 'stopped'),
    loadCredential: credentials.load,
    saveCredential: credentials.save,
    connect,
    disconnect,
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
    backgroundSound: readonly(backgroundSound),
    setBackgroundSound,
    listenBoost: readonly(listenBoost),
    setListenBoost,
    enableAudio
  }
}

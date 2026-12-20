import { computed, onBeforeUnmount, readonly, ref } from 'vue'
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
import type { MonitorConnectionState } from '../types/monitor'
import { getMediaToken, monitorApiBase, MonitorApiError } from '../utils/monitorApi'
import { MonitorAudio, usesNativeMonitorAudio, type NativeMonitorAudioStatus } from '../utils/nativeMonitorAudio'
import { useMonitorCredential } from './useMonitorCredential'

const ACCESS_REMOVED = 'This device no longer has access to the monitor'

export const useMonitorViewer = () => {
  const credentials = useMonitorCredential()
  const state = ref<MonitorConnectionState>('disabled')
  const error = ref<string | null>(null)
  const muted = ref(false)
  const audioBlocked = ref(false)
  const videoAvailable = ref(false)
  // iOS: audio plays natively (keeps going locked); this view only shows video.
  const nativeAudio = usesNativeMonitorAudio()
  const nativeStatus = ref<NativeMonitorAudioStatus | null>(null)
  let nativeListener: Promise<PluginListenerHandle> | null = null
  // Started once per visit; after that only the Listen button restarts it, so
  // a lock-screen stop is not undone by the video connection's own retries.
  let nativeStarted = false
  let room: Room | null = null
  let videoElement: HTMLVideoElement | null = null
  let audioElement: HTMLAudioElement | null = null
  let videoTrack: RemoteVideoTrack | null = null
  let audioTrack: RemoteAudioTrack | null = null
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
      if (audioElement) {
        audioTrack.attach(audioElement)
        audioElement.muted = muted.value
        void audioElement.play().catch(() => { audioBlocked.value = true })
      }
    }
  }

  const detachTrack = (track: RemoteTrack): void => {
    track.detach()
    if (track === videoTrack) {
      videoTrack = null
      videoAvailable.value = false
    }
    if (track === audioTrack) audioTrack = null
  }

  const stopNativeAudio = (): void => {
    if (nativeAudio) void MonitorAudio.stop().catch(() => undefined)
  }

  // A revoked or unknown device will never succeed; stop everything, no retries.
  const accessRemoved = (): void => {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    room?.disconnect()
    room = null
    videoAvailable.value = false
    stopNativeAudio()
    error.value = ACCESS_REMOVED
    state.value = 'error'
  }

  const applyNativeStatus = (status: NativeMonitorAudioStatus): void => {
    nativeStatus.value = status
    muted.value = status.muted
    if (status.accessRemoved && state.value !== 'error') accessRemoved()
  }

  const startNativeAudio = async (credential: { deviceId: string; secret: string }): Promise<void> => {
    if (!nativeAudio || disposed) return
    nativeStarted = true
    nativeListener ??= MonitorAudio.addListener('statusChange', applyNativeStatus)
    try {
      applyNativeStatus(await MonitorAudio.start({
        apiBase: monitorApiBase(),
        deviceId: credential.deviceId,
        secret: credential.secret
      }))
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : 'Nursery audio could not start'
    }
  }

  const scheduleRetry = (): void => {
    if (disposed || retryTimer) return
    state.value = navigator.onLine ? 'reconnecting' : 'offline'
    retryTimer = setTimeout(() => {
      retryTimer = null
      void connect()
    }, Math.min(30_000, 1_000 * 2 ** attempt++))
  }

  const disconnect = (): void => {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    videoTrack?.detach()
    audioTrack?.detach()
    videoTrack = null
    audioTrack = null
    room?.disconnect()
    room = null
    state.value = 'disabled'
    videoAvailable.value = false
    stopNativeAudio()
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
    room?.disconnect()
    state.value = 'connecting'
    error.value = null
    if (nativeAudio && !nativeStarted) void startNativeAudio(credential)
    try {
      const media = await getMediaToken(credential, 'video')
      const nextRoom = new Room({ adaptiveStream: true })
      room = nextRoom
      if (nativeAudio) nextRoom.on(RoomEvent.TrackPublished, publication => subscribeToVideo(publication))
      nextRoom.on(RoomEvent.TrackSubscribed, (track, publication) => {
        // Native owns audio on iOS; never play a web audio track there.
        if (nativeAudio && track.kind === Track.Kind.Audio) {
          void publication.setSubscribed(false)
          return
        }
        attachTrack(track)
      })
      nextRoom.on(RoomEvent.TrackUnsubscribed, track => detachTrack(track))
      nextRoom.on(RoomEvent.Reconnecting, () => { state.value = 'reconnecting' })
      nextRoom.on(RoomEvent.Reconnected, () => { state.value = 'connected'; attempt = 0 })
      nextRoom.on(RoomEvent.Disconnected, reason => {
        videoAvailable.value = false
        if (reason !== DisconnectReason.CLIENT_INITIATED) scheduleRetry()
      })
      await nextRoom.connect(media.wsUrl, media.token, { autoSubscribe: !nativeAudio })
      if (nativeAudio) {
        for (const participant of nextRoom.remoteParticipants.values()) {
          for (const publication of participant.trackPublications.values()) subscribeToVideo(publication)
        }
      }
      attempt = 0
      state.value = 'connected'
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : 'Could not connect to the nursery'
      if (cause instanceof MonitorApiError && (cause.status === 401 || cause.status === 403)) {
        accessRemoved()
        return
      }
      scheduleRetry()
    }
  }

  const setVideoElement = (element: HTMLVideoElement | null): void => {
    if (videoElement && videoTrack) videoTrack.detach(videoElement)
    videoElement = element
    if (videoElement && videoTrack) videoTrack.attach(videoElement)
  }

  const setAudioElement = (element: HTMLAudioElement | null): void => {
    if (audioElement && audioTrack) audioTrack.detach(audioElement)
    audioElement = element
    if (audioElement && audioTrack) audioTrack.attach(audioElement)
  }

  const setMuted = (value: boolean): void => {
    muted.value = value
    if (nativeAudio) {
      void MonitorAudio.setMuted({ muted: value }).catch(() => undefined)
      return
    }
    if (audioElement) audioElement.muted = value
  }

  const enableAudio = async (): Promise<void> => {
    if (nativeAudio) {
      const credential = credentials.credential.value
      if (credential && credential.role !== 'monitor') await startNativeAudio(credential)
      return
    }
    await room?.startAudio()
    if (audioElement) await audioElement.play()
    audioBlocked.value = false
  }

  const handleVisibility = (): void => syncVideoSubscription()
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleVisibility)
  onBeforeUnmount(() => {
    disposed = true
    document.removeEventListener('visibilitychange', handleVisibility)
    disconnect()
    void nativeListener?.then(handle => handle.remove()).catch(() => undefined)
  })

  return {
    credential: credentials.credential,
    credentialReady: credentials.ready,
    state: readonly(state),
    error: readonly(error),
    muted: readonly(muted),
    audioBlocked: readonly(audioBlocked),
    videoAvailable: readonly(videoAvailable),
    nativeAudio,
    nativeStatus: readonly(nativeStatus),
    /** Native audio exists but is not playing (stopped from the lock screen, say). */
    nativeAudioStopped: computed(() => nativeAudio && state.value !== 'error' && nativeStatus.value?.state === 'stopped'),
    loadCredential: credentials.load,
    saveCredential: credentials.save,
    connect,
    disconnect,
    setVideoElement,
    setAudioElement,
    setMuted,
    enableAudio
  }
}

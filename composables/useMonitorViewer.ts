import { onBeforeUnmount, readonly, ref } from 'vue'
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
import type { MonitorConnectionState } from '../types/monitor'
import { getMediaToken, MonitorApiError } from '../utils/monitorApi'
import { useMonitorCredential } from './useMonitorCredential'

export const useMonitorViewer = () => {
  const credentials = useMonitorCredential()
  const state = ref<MonitorConnectionState>('disabled')
  const error = ref<string | null>(null)
  const muted = ref(false)
  const audioBlocked = ref(false)
  const videoAvailable = ref(false)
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

  const connect = async (): Promise<void> => {
    await credentials.load()
    const credential = credentials.credential.value
    if (!credential || credential.role === 'monitor' || disposed) return
    room?.disconnect()
    state.value = 'connecting'
    error.value = null
    try {
      const media = await getMediaToken(credential)
      const nextRoom = new Room({ adaptiveStream: true })
      room = nextRoom
      nextRoom.on(RoomEvent.TrackSubscribed, track => attachTrack(track))
      nextRoom.on(RoomEvent.TrackUnsubscribed, track => detachTrack(track))
      nextRoom.on(RoomEvent.Reconnecting, () => { state.value = 'reconnecting' })
      nextRoom.on(RoomEvent.Reconnected, () => { state.value = 'connected'; attempt = 0 })
      nextRoom.on(RoomEvent.Disconnected, reason => {
        videoAvailable.value = false
        if (reason !== DisconnectReason.CLIENT_INITIATED) scheduleRetry()
      })
      await nextRoom.connect(media.wsUrl, media.token, { autoSubscribe: true })
      attempt = 0
      state.value = 'connected'
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : 'Could not connect to the nursery'
      // A revoked or unknown device will never succeed; stop retrying.
      if (cause instanceof MonitorApiError && (cause.status === 401 || cause.status === 403)) {
        error.value = 'This device no longer has access to the monitor'
        state.value = 'error'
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
    if (audioElement) audioElement.muted = value
  }

  const enableAudio = async (): Promise<void> => {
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
  })

  return {
    credential: credentials.credential,
    credentialReady: credentials.ready,
    state: readonly(state),
    error: readonly(error),
    muted: readonly(muted),
    audioBlocked: readonly(audioBlocked),
    videoAvailable: readonly(videoAvailable),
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

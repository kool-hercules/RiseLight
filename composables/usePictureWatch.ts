import { onBeforeUnmount, readonly, ref } from 'vue'
import { createPictureEvidence, type PictureEvidence, type PictureLook, type PictureState } from '../utils/pictureEvidence'

const LOOK_EVERY_MS = 1_000
/** Sooner while waiting, so a good picture isn't doubted for long. */
const LOOK_WAITING_MS = 250

/** Checks that one viewer's picture keeps moving, for as long as it has a track. */
export const usePictureWatch = (element: () => HTMLVideoElement | null) => {
  /** 'none': there is no picture to watch. */
  const picture = ref<PictureState | 'none'>('none')
  let evidence: PictureEvidence | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  // Two counts, because either may be missing or stay at zero in some browser:
  // the element's total, and one callback per frame shown.
  let followed: HTMLVideoElement | null = null
  let callback = 0
  let called = 0
  const follow = (video: HTMLVideoElement | null): void => {
    if (video === followed) return
    if (callback) followed?.cancelVideoFrameCallback?.(callback)
    callback = 0
    followed = video
    if (!video?.requestVideoFrameCallback) return
    const next = (): void => {
      callback = video.requestVideoFrameCallback(() => {
        if (followed !== video) return
        called++
        next()
      })
    }
    next()
  }
  const lookAt = (video: HTMLVideoElement): PictureLook => {
    const total = video.getVideoPlaybackQuality?.()?.totalVideoFrames
    return {
      frames: total === undefined && !video.requestVideoFrameCallback ? null : (total ?? 0) + called,
      picture: video.videoWidth > 0 && video.readyState >= 2,
      paused: video.paused
    }
  }

  const look = (): void => {
    if (!evidence) return
    const video = element()
    follow(video)
    // A hidden page is sent no picture (roomSource.ts).
    if (document.visibilityState !== 'visible' || !video) {
      evidence.returned()
      picture.value = 'waiting'
    } else {
      picture.value = evidence.look(lookAt(video), Date.now())
    }
    timer = setTimeout(look, picture.value === 'waiting' ? LOOK_WAITING_MS : LOOK_EVERY_MS)
  }

  const stop = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
    evidence = null
    follow(null)
    called = 0
    picture.value = 'none'
  }
  /** A new track: nothing of the last one counts. */
  const start = (): void => {
    stop()
    evidence = createPictureEvidence()
    look()
  }
  onBeforeUnmount(stop)

  return { picture: readonly(picture), start, stop }
}

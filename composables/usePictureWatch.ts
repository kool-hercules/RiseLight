import { onBeforeUnmount, readonly, ref } from 'vue'
import { createFrameCount } from '../utils/frameCount'
import { createPictureEvidence, type PictureEvidence, type PictureLook, type PictureState } from '../utils/pictureEvidence'

const LOOK_EVERY_MS = 1_000
/** Sooner while waiting, so a good picture isn't doubted for long. */
const LOOK_WAITING_MS = 250

/** Checks that one viewer's picture keeps moving, for as long as it has a track. */
export const usePictureWatch = (element: () => HTMLVideoElement | null, seen = (): boolean => document.visibilityState === 'visible') => {
  /** 'none': there is no picture to watch. */
  const picture = ref<PictureState | 'none'>('none')
  let evidence: PictureEvidence | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const count = createFrameCount()
  const lookAt = (video: HTMLVideoElement): PictureLook => ({
    frames: count.frames(video),
    picture: video.videoWidth > 0 && video.readyState >= 2,
    paused: video.paused
  })

  const look = (): void => {
    if (!evidence) return
    const video = element()
    count.follow(video)
    // Where nobody sees it, no picture is sent (roomSource.ts).
    if (!seen() || !video) {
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
    count.stop()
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

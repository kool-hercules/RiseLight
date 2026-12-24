import { onBeforeUnmount, readonly, ref } from 'vue'
import { createPictureEvidence, type PictureEvidence, type PictureState } from '../utils/pictureEvidence'

const LOOK_EVERY_MS = 1_000
/** Sooner while waiting, so a good picture isn't doubted for long. */
const LOOK_WAITING_MS = 250

const framesShown = (video: HTMLVideoElement): number | null => video.getVideoPlaybackQuality?.().totalVideoFrames ?? null

/** Checks that one viewer's picture keeps moving, for as long as it has a track. */
export const usePictureWatch = (element: () => HTMLVideoElement | null) => {
  /** 'none': there is no picture to watch. */
  const picture = ref<PictureState | 'none'>('none')
  let evidence: PictureEvidence | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const look = (): void => {
    if (!evidence) return
    const video = element()
    // A hidden page is sent no picture (roomSource.ts).
    if (document.visibilityState !== 'visible' || !video) {
      evidence.returned()
      picture.value = 'waiting'
    } else {
      picture.value = evidence.look(framesShown(video), video.paused, Date.now())
    }
    timer = setTimeout(look, picture.value === 'waiting' ? LOOK_WAITING_MS : LOOK_EVERY_MS)
  }

  const stop = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
    evidence = null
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

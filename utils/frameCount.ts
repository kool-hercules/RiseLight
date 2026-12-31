/**
 * How many frames a video has shown. Its `currentTime` keeps running while the picture is
 * frozen. Two counts, because either may be missing or stay at zero in some browser: the
 * element's total, and one callback per frame shown.
 */
export const createFrameCount = () => {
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
  return {
    follow,
    /** Null where the browser has no way to count them. */
    frames: (video: HTMLVideoElement): number | null => {
      const total = video.getVideoPlaybackQuality?.()?.totalVideoFrames
      return total === undefined && !video.requestVideoFrameCallback ? null : (total ?? 0) + called
    },
    stop: (): void => {
      follow(null)
      called = 0
    }
  }
}

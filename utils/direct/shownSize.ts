/** Longer than the usual picture's 1280 by enough to look soft. */
const SOFT_FROM = 1600

/** Whether a picture is on the screen so large, enlarged or zoomed, that more detail would show. */
export const showsDetail = (video: HTMLVideoElement | null): boolean => {
  // Dimmed for the night: nobody looks.
  if (!video || video.dataset.unseen !== undefined) return false
  const { width, height } = video.getBoundingClientRect()
  return Math.max(width, height) * (window.devicePixelRatio || 1) > SOFT_FROM
}

import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

// A room's picture in iOS's small window, over other apps. Only in the iPhone
// app: its sound is native (NurseryAudioController.swift), so nothing that
// happens to this window reaches it. iOS shows one window at a time.
//
// WebKit calls a page visible for as long as it has a window, with the phone
// locked too, and goes on doing so after the window is closed behind another app.
// Going by that alone, a picture nobody sees would be sent all night. So the app
// says where it is (PictureWindowPlugin.swift), everything that runs on the watching page
// asks here and not the browser, and the window never outlives its picture:
// a stream taken from it while it is open leaves WebKit sure of a window that is gone.

const PictureWindow = registerPlugin<{
  addListener(event: 'place', listener: (place: { at: 'front' | 'away' | 'locked' }) => void): Promise<PluginListenerHandle>
}>('PictureWindow')

/** In case nobody closes it, or iOS doesn't say that the phone is locked: it can't without a passcode. */
export const WINDOW_LASTS_MS = 60 * 60_000
export const EXIT_LIMIT_MS = 2_000

/** Not in a browser or a Home Screen app, nor in older builds of the iPhone app. */
export const canOpenPictureWindow = (): boolean =>
  Capacitor.isPluginAvailable('PictureWindow') && document.pictureInPictureEnabled === true

let shown: HTMLVideoElement | null = null
let away = false
/** How often the phone was locked. */
let locks = 0
let following = false
let timer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()
const tell = (): void => { for (const listener of [...listeners]) listener() }

/** Whether anybody can see the page itself. */
export const isPageSeen = (): boolean => document.visibilityState === 'visible' && !away
/** The app is behind another one, and this picture isn't in the window either. The page runs on all the same. */
export const isPictureLeft = (video: HTMLVideoElement | null): boolean => away && (video === null || video !== shown)
/** Whether anybody can see this picture: on the page, or in the window. */
export const isPictureSeen = (video: HTMLVideoElement | null): boolean => document.visibilityState === 'visible' && !isPictureLeft(video)

/** Whether this picture is in the window, which is small whatever size it has on the page. */
export const isPictureInWindow = (video: HTMLVideoElement | null): boolean => video !== null && video === shown
/** Whether it is looked at on the page, at the size it has there. */
export const isPictureOnPage = (video: HTMLVideoElement | null): boolean => isPageSeen() && !isPictureInWindow(video)

/** Whenever isPictureSeen() may have changed. */
export const onPictureSeen = (listener: () => void): (() => void) => {
  listeners.add(listener)
  document.addEventListener('visibilitychange', listener)
  return () => {
    listeners.delete(listener)
    document.removeEventListener('visibilitychange', listener)
  }
}
/** Whenever isPageSeen() has changed: once, whoever says it first. */
export const onPageSeen = (listener: () => void): (() => void) => {
  let last = isPageSeen()
  return onPictureSeen(() => {
    const before = last
    last = isPageSeen()
    if (!following || last !== before) listener()
  })
}

const ended = (video: HTMLVideoElement): void => {
  if (shown !== video) return
  shown = null
  if (timer) clearTimeout(timer)
  timer = null
  tell()
}

/** Call it before the window's picture is taken away. Without a video: whichever is open. */
export const closePictureWindow = (video = shown): void => {
  if (!video || video !== shown) return
  ended(video)
  if (document.pictureInPictureElement === video) void exit(video)
}
/** Closes what iOS shows. Where it refuses, or doesn't answer, the window at least loses its picture, which would stand still. */
const exit = async (video: HTMLVideoElement): Promise<void> => {
  let late: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      document.exitPictureInPicture(),
      new Promise((_, reject) => { late = setTimeout(reject, EXIT_LIMIT_MS) })
    ])
  } catch {
    if (document.pictureInPictureElement !== video || shown === video) return
    video.srcObject = null
    // On the page it gets it back.
    tell()
  } finally {
    clearTimeout(late)
  }
}

const at = (place: 'front' | 'away' | 'locked'): void => {
  if (place === 'locked') {
    locks++
    return closePictureWindow()
  }
  const back = away && place === 'front'
  away = place === 'away'
  // The picture goes back to where it was on the page.
  if (back) closePictureWindow()
  tell()
}
const follow = (): void => {
  if (following) return
  following = true
  void PictureWindow.addListener('place', place => at(place.at)).catch(() => { following = false })
  // Should the app's word be lost: a page that was hidden and no longer is, is in front.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') at('front') })
  // So is one that is touched.
  document.addEventListener('pointerdown', () => { if (away) at('front') }, true)
}

/** Straight from a tap, or iOS refuses. False if it didn't open. */
export const openPictureWindow = async (video: HTMLVideoElement): Promise<boolean> => {
  follow()
  const before = { shown, locks }
  try {
    await video.requestPictureInPicture()
  } catch {
    return false
  }
  shown = video
  tell()
  // Also stopped in the window, by a call, or by iOS: then nothing of it is sent either.
  const over = (): void => closePictureWindow(video)
  const gone = (): void => {
    video.removeEventListener('pause', over)
    video.removeEventListener('leavepictureinpicture', gone)
    // Not closePictureWindow: another room's window may have taken its place.
    ended(video)
    // Closing it pauses the picture: back on the page it has to play again.
    tell()
  }
  video.addEventListener('pause', over)
  video.addEventListener('leavepictureinpicture', gone)
  if (timer) clearTimeout(timer)
  timer = setTimeout(closePictureWindow, WINDOW_LASTS_MS)
  // It went, or the phone was locked, while iOS was opening the window.
  if (!video.srcObject || video.paused || locks !== before.locks) over()
  return shown === video
}

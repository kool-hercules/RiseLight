import { Capacitor, registerPlugin } from '@capacitor/core'
import { applyNightViewCurve, type NightViewCurve } from '../composables/useNightView'

// One picture of the nursery, from the screen to this phone's own photos. It is
// made here and handed to iOS or the browser: never to a server, and nothing of
// it is kept.

/** ios/App/App/PictureSaverPlugin.swift: may add to Photos, and see nothing there. */
const PictureSaver = registerPlugin<{ save(options: { data: string }): Promise<void> }>('PictureSaver')

/**
 * 'saved' only where that is known. A browser tells neither what was chosen in
 * the share sheet nor whether a download was kept.
 */
export type SaveOutcome = 'saved' | 'shared' | 'downloaded' | 'cancelled' | 'denied' | 'failed'

export const SAVE_WORDS: Record<SaveOutcome, string> = {
  saved: 'Saved to Photos',
  shared: 'If you chose Save Image, it’s in Photos',
  downloaded: 'Sent to your downloads. Check that it’s there',
  cancelled: 'Not saved',
  denied: 'Not saved. Allow RiseLight to add photos in this device’s Settings',
  failed: 'Not saved. Try again'
}

/** The Android app has no way to save one yet, nor do older builds of the iPhone app. */
export const canSavePictures = (): boolean => !Capacitor.isNativePlatform() || Capacitor.isPluginAvailable('PictureSaver')

/** The maths of the page's night view filter, whose SVG Safari can't draw into a canvas. */
export const brighten = (pixels: Uint8ClampedArray, curve: NightViewCurve): void => {
  const shown = Uint8ClampedArray.from({ length: 256 }, (_, value) => applyNightViewCurve(curve, value / 255) * 255)
  const keep = curve.saturation
  for (let at = 0; at < pixels.length; at += 4) {
    const grey = (.213 * pixels[at]! + .715 * pixels[at + 1]! + .072 * pixels[at + 2]!) * (1 - keep)
    for (let colour = at; colour < at + 3; colour++) pixels[colour] = shown[Math.min(255, Math.round(grey + keep * pixels[colour]!))]!
  }
}

/** The whole picture as it arrived, in base64. Null without one. */
const take = (video: HTMLVideoElement, curve?: NightViewCurve): string | null => {
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) return null
  const canvas = document.createElement('canvas')
  canvas.width = video.videoWidth
  canvas.height = video.videoHeight
  const context = canvas.getContext('2d')
  if (!context) return null
  context.drawImage(video, 0, 0)
  if (curve) {
    const image = context.getImageData(0, 0, canvas.width, canvas.height)
    brighten(image.data, curve)
    context.putImageData(image, 0, 0)
  }
  return canvas.toDataURL('image/jpeg', .92).split('base64,')[1] || null
}

const two = (value: number): string => String(value).padStart(2, '0')
const fileName = (now: Date): string =>
  `RiseLight ${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${[now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join('.')}.jpg`

/** On an iPhone or iPad only the share sheet reaches Photos; a download ends in Files. */
const sharesPictures = (file: File): boolean =>
  (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)) &&
  navigator.canShare?.({ files: [file] }) === true

/** Call it straight from a tap: the share sheet opens only then, so nothing is waited for before it. */
export const savePicture = async (video: HTMLVideoElement, curve?: NightViewCurve): Promise<SaveOutcome> => {
  try {
    const data = take(video, curve)
    if (!data) return 'failed'
    if (Capacitor.isNativePlatform()) {
      await PictureSaver.save({ data })
      return 'saved'
    }
    const file = new File([Uint8Array.from(atob(data), letter => letter.charCodeAt(0))], fileName(new Date()), { type: 'image/jpeg' })
    if (sharesPictures(file)) {
      await navigator.share({ files: [file] })
      return 'shared'
    }
    const link = document.createElement('a')
    link.href = URL.createObjectURL(file)
    link.download = file.name
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
    return 'downloaded'
  } catch (cause) {
    if ((cause as Error)?.name === 'AbortError') return 'cancelled'
    return (cause as { code?: string })?.code === 'denied' ? 'denied' : 'failed'
  }
}

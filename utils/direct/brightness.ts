const WIDTH = 32
const HEIGHT = 18
const LIMIT_MS = 3_000

/** The mean of the middle half, so that neither a lamp nor a black corner decides. */
export const middleBrightness = (pixels: ArrayLike<number>): number => {
  const grey = Array.from({ length: pixels.length / 4 }, (_, at) => 0.299 * pixels[at * 4]! + 0.587 * pixels[at * 4 + 1]! + 0.114 * pixels[at * 4 + 2]!)
    .sort((one, other) => one - other)
  const middle = grey.slice(Math.floor(grey.length / 4), Math.ceil(grey.length * 3 / 4))
  return middle.reduce((sum, value) => sum + value, 0) / middle.length
}

/** How bright one frame of the camera is, 0 to 255. Null if none came. It never leaves this function. */
export const brightnessOf = async (track: MediaStreamTrack): Promise<number | null> => {
  const picture = document.createElement('video')
  Object.assign(picture, { muted: true, playsInline: true })
  // Safari may not play one that isn't in the page.
  Object.assign(picture.style, { position: 'fixed', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' })
  picture.setAttribute('aria-hidden', 'true')
  document.body.append(picture)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const came = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), LIMIT_MS)
      if ('requestVideoFrameCallback' in picture) picture.requestVideoFrameCallback(() => resolve(true))
      else (picture as HTMLVideoElement).addEventListener('loadeddata', () => resolve(true))
    })
    picture.srcObject = new MediaStream([track])
    void picture.play().catch(() => undefined)
    if (!await came) return null
    const canvas = document.createElement('canvas')
    Object.assign(canvas, { width: WIDTH, height: HEIGHT })
    const drawing = canvas.getContext('2d', { willReadFrequently: true })
    if (!drawing) return null
    drawing.drawImage(picture, 0, 0, WIDTH, HEIGHT)
    return middleBrightness(drawing.getImageData(0, 0, WIDTH, HEIGHT).data)
  } finally {
    clearTimeout(timer)
    picture.srcObject = null
    picture.remove()
  }
}

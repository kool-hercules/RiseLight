// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ on: false, has: true, save: vi.fn() }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => native.on, isPluginAvailable: () => native.has },
  registerPlugin: () => ({ save: native.save })
}))
import { applyNightViewCurve, NIGHT_VIEW_CURVES, nightViewCurveOf } from '../composables/useNightView'
import { brighten, canSavePictures, savePicture } from '../utils/savePicture'

// The browser's ways to save are in e2e/zoomSaveDim.watching.spec.ts.
const video = { videoWidth: 4, videoHeight: 2, readyState: 4 } as HTMLVideoElement
beforeEach(() => {
  native.on = native.has = true
  native.save.mockReset().mockResolvedValue(undefined)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as never)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,QUJD')
})

it('in the app says saved only once Photos has it', async () => {
  expect(await savePicture(video)).toBe('saved')
  expect(native.save).toHaveBeenCalledWith({ data: 'QUJD' })
  native.save.mockRejectedValue(Object.assign(new Error('no'), { code: 'denied' }))
  expect(await savePicture(video)).toBe('denied')
  native.save.mockRejectedValue(new Error('full'))
  expect(await savePicture(video)).toBe('failed')
})

it('saves nothing without a picture, and isn’t offered by an app that can’t', async () => {
  expect(await savePicture({ ...video, readyState: 1 } as HTMLVideoElement)).toBe('failed')
  expect(native.save).not.toHaveBeenCalled()
  expect(canSavePictures()).toBe(true)
  native.has = false
  expect(canSavePictures()).toBe(false)
  native.on = false
  expect(canSavePictures()).toBe(true)
})

it('saves a dark room as night view shows it', () => {
  const curve = nightViewCurveOf('url(#riselight-night-view-strong)')!
  expect(curve).toBe(NIGHT_VIEW_CURVES.strong)
  expect(nightViewCurveOf(undefined)).toBeUndefined()
  const pixels = Uint8ClampedArray.from([26, 26, 26, 255, 60, 20, 10, 255])
  brighten(pixels, curve)
  expect(pixels[0]).toBeCloseTo(applyNightViewCurve(curve, 26 / 255) * 255, -1)
  // Strong is grey.
  expect([pixels[4], pixels[4]]).toEqual([pixels[5], pixels[6]])
  expect(pixels[7]).toBe(255)
})

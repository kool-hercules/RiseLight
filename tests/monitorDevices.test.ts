// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const device = (kind: MediaDeviceKind, deviceId: string, label: string) => ({ kind, deviceId, label, groupId: '' }) as MediaDeviceInfo

const load = async (list: MediaDeviceInfo[]) => {
  vi.resetModules()
  vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: vi.fn(async () => list), addEventListener: vi.fn() } })
  const { useMonitorDevices } = await import('../composables/useMonitorDevices')
  const devices = useMonitorDevices()
  await devices.refresh()
  return devices
}

describe('nursery camera and microphone choice', () => {
  beforeEach(() => localStorage.clear())

  it('skips a virtual camera that registered itself as the default', async () => {
    const devices = await load([device('videoinput', 'virtual', 'Lumina Camera'), device('videoinput', 'facetime', 'FaceTime HD Camera')])
    expect(devices.cameraId.value).toBe('facetime')
  })

  it('leaves the choice to the browser (front/back flip) when the default is a real camera', async () => {
    const devices = await load([device('videoinput', 'front', 'Front Camera'), device('videoinput', 'back', 'Back Camera')])
    expect(devices.cameraId.value).toBeNull()
  })

  it('counts the cameras without reading the list, which would make a saved one count', async () => {
    const list = [device('videoinput', 'front', 'Front Camera'), device('videoinput', 'back', 'Back Camera'), device('audioinput', 'mic', 'Mic')]
    const devices = await load([])
    devices.selectCamera('back')
    vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue(list)
    expect(await devices.countCameras()).toBe(2)
    expect([devices.cameras.value, devices.cameraId.value, devices.chosenCamera.value]).toEqual([[], null, 'back'])
  })

  it('remembers an explicit choice on this device and ignores it once unplugged', async () => {
    let devices = await load([device('videoinput', 'front', 'Front Camera'), device('videoinput', 'usb', 'USB Camera'), device('audioinput', 'mic', 'USB Mic')])
    devices.selectCamera('usb')
    devices.selectMicrophone('mic')
    devices = await load([device('videoinput', 'front', 'Front Camera'), device('videoinput', 'usb', 'USB Camera'), device('audioinput', 'mic', 'USB Mic')])
    expect(devices.cameraId.value).toBe('usb')
    expect(devices.microphoneId.value).toBe('mic')
    devices = await load([device('videoinput', 'front', 'Front Camera')])
    expect(devices.cameraId.value).toBeNull()
    expect(devices.microphoneId.value).toBeNull()
  })
})

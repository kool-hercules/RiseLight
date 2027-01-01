import { computed, readonly, ref } from 'vue'
import { getBrowserStorage, safeGetItem, safeSetItem } from '../utils/safeStorage'

// Which camera and microphone the nursery streams from. Device IDs belong to
// this browser/device only, so they live in local storage rather than in the
// portable settings.
const STORAGE_KEY = 'riselight-monitor-devices-v1'

// Virtual cameras (screen-effects and streaming apps) often register as the
// system default and stream a placeholder. Skip them unless chosen on purpose.
const VIRTUAL_CAMERA = /virtual|lumina|obs|snap camera|camo|mmhmm|ndi|manycam|droidcam|epoccam|continuity desk view/i

interface Stored { camera: string | null; microphone: string | null }

const read = (): Stored => {
  try {
    const value = JSON.parse(safeGetItem(getBrowserStorage(), STORAGE_KEY) ?? '{}') as Partial<Stored>
    return { camera: value.camera ?? null, microphone: value.microphone ?? null }
  } catch {
    return { camera: null, microphone: null }
  }
}

const stored = read()
const cameras = ref<MediaDeviceInfo[]>([])
const microphones = ref<MediaDeviceInfo[]>([])
const chosenCamera = ref<string | null>(stored.camera)
const chosenMicrophone = ref<string | null>(stored.microphone)
let listening = false

const save = (): void => {
  safeSetItem(getBrowserStorage(), STORAGE_KEY, JSON.stringify({ camera: chosenCamera.value, microphone: chosenMicrophone.value }))
}

/** Only how many there are. The list itself would make a saved camera count, and change to it. */
const countCameras = async (): Promise<number> => {
  const found = await navigator.mediaDevices?.enumerateDevices?.() ?? []
  return found.filter(({ kind, deviceId }) => kind === 'videoinput' && deviceId).length
}

/** Device labels and IDs are only available after camera/mic permission. */
const refresh = async (): Promise<void> => {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.deviceId)
  cameras.value = devices.filter(device => device.kind === 'videoinput')
  microphones.value = devices.filter(device => device.kind === 'audioinput')
  if (!listening) {
    listening = true
    navigator.mediaDevices.addEventListener?.('devicechange', () => void refresh())
  }
}

// The camera to request: the saved choice if it is still attached, otherwise
// the first real camera when the default is a virtual one. null means "let
// the browser pick", which on phones and tablets follows the front/back flip.
const cameraId = computed<string | null>(() => {
  const list = cameras.value
  if (chosenCamera.value && list.some(device => device.deviceId === chosenCamera.value)) return chosenCamera.value
  if (list.length && VIRTUAL_CAMERA.test(list[0].label)) {
    return list.find(device => !VIRTUAL_CAMERA.test(device.label))?.deviceId ?? null
  }
  return null
})

const microphoneId = computed<string | null>(() => {
  const list = microphones.value
  return chosenMicrophone.value && list.some(device => device.deviceId === chosenMicrophone.value)
    ? chosenMicrophone.value
    : null
})

const selectCamera = (id: string | null): void => {
  chosenCamera.value = id
  save()
}

const selectMicrophone = (id: string | null): void => {
  chosenMicrophone.value = id
  save()
}

/** Storage couldn't be read before. What was chosen here since then stays. */
const lookAgain = (): void => {
  const { camera, microphone } = read()
  chosenCamera.value ??= camera
  chosenMicrophone.value ??= microphone
}

export const useMonitorDevices = () => ({
  cameras: readonly(cameras),
  microphones: readonly(microphones),
  cameraId,
  /** The saved choice, whether or not it is attached. */
  chosenCamera: readonly(chosenCamera),
  microphoneId,
  refresh,
  countCameras,
  selectCamera,
  selectMicrophone,
  lookAgain
})

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { DeviceCredential, MonitorConnectionState } from '../../types/monitor'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import { useMonitorCredential } from '../../composables/useMonitorCredential'
import { useMonitorDevices } from '../../composables/useMonitorDevices'
import { getNurseryClaimState, MonitorApiError } from '../../utils/monitorApi'
import NurseryManager from '../monitor/NurseryManager.vue'
import JoinFamily from './JoinFamily.vue'

// This nursery's camera and microphone, and joining it to a family that
// already has another one.

const props = defineProps<{
  enabled: boolean
  state: MonitorConnectionState
  viewerCount: number
  cameraFacing: 'user' | 'environment'
  publisherError?: string | null
}>()

const emit = defineEmits<{
  'update-enabled': [enabled: boolean]
  'flip-camera': []
  'preview-camera': [element: HTMLVideoElement]
  'stop-camera-preview': []
}>()

const family = useMonitorFamily()
const credentials = useMonitorCredential()
const devices = useMonitorDevices()
const deviceLabel = (device: MediaDeviceInfo, index: number, kind: string): string => device.label || `${kind} ${index + 1}`
const previewing = ref(false)
const previewVideo = ref<HTMLVideoElement | null>(null)

// The status line under the switch doubles as the error line, so an error
// coming and going swaps text in place instead of pushing the controls down.
const errorText = computed(() => family.error.value || props.publisherError || null)
const statusText = computed(() =>
  props.enabled ? `${props.state}${props.viewerCount ? ` · ${props.viewerCount} watching` : ''}` : 'Off'
)

const togglePreview = async (): Promise<void> => {
  previewing.value = !previewing.value
  if (!previewing.value) {
    emit('stop-camera-preview')
    return
  }
  await nextTick()
  if (previewVideo.value) emit('preview-camera', previewVideo.value)
}

// Sets this device up as a nursery the first time. False if that failed.
const setUp = async (): Promise<boolean> => {
  if (family.credential.value) return true
  try {
    await family.initialize('Nursery')
    return true
  } catch {
    return false
  }
}

const turnOn = async (): Promise<boolean> => {
  if (!await setUp()) return false
  if (!props.enabled) emit('update-enabled', true)
  return true
}

const toggle = async (event: Event): Promise<void> => {
  const enabled = (event.target as HTMLInputElement).checked
  if (enabled && !await setUp()) {
    ;(event.target as HTMLInputElement).checked = false
    return
  }
  emit('update-enabled', enabled)
  if (enabled) await family.refresh()
}

// Another device took over this nursery, or it was removed: the server refuses
// it for good, and it can only start again as a new device. Only the server's
// own 401 counts, never a failed or unanswered request, and nothing is cleared
// until someone here asks for it.
const removed = ref(false)
const settingUpAgain = ref(false)
const setUpError = ref<string | null>(null)
let latestCheck = 0

/** Whether the server refuses this device, or null when it didn't say. */
const checkRemoved = async (): Promise<boolean | null> => {
  const credential = family.credential.value as DeviceCredential | null
  if (credential?.role !== 'monitor') return null
  const check = ++latestCheck
  let answer: boolean | null = null
  try {
    await getNurseryClaimState(credential)
    answer = false
  } catch (cause) {
    if (cause instanceof MonitorApiError && cause.status === 401) answer = true
  }
  if (check !== latestCheck || family.credential.value?.deviceId !== credential.deviceId) return null
  if (answer !== null) removed.value = answer
  return answer
}

const setUpAgain = async (): Promise<void> => {
  if (settingUpAgain.value) return
  settingUpAgain.value = true
  setUpError.value = null
  try {
    const refused = await checkRemoved()
    if (refused === null) setUpError.value = 'Could not check with the server. Check the connection and try again.'
    if (!refused) return
    await credentials.clear()
    family.forget()
    removed.value = false
    emit('update-enabled', false)
  } catch {
    setUpError.value = 'Could not clear the old setup from this device. Try again.'
  } finally {
    settingUpAgain.value = false
  }
}

watch(() => props.publisherError, error => { if (error) void checkRemoved() })
onMounted(() => {
  void devices.refresh()
  void checkRemoved()
})
onBeforeUnmount(() => {
  emit('stop-camera-preview')
})
</script>

<template>
  <div class="settings-section">
    <h3 class="settings-section__heading">Baby monitor</h3>
    <p class="text-xs text-gray-500 mb-4">Secure live video and audio while RiseLight stays open in the nursery.</p>

    <label class="flex items-center justify-between gap-4 cursor-pointer">
      <span class="min-w-0">
        <span class="block text-sm font-medium">Monitor</span>
        <span
          class="monitor-status"
          :class="errorText ? 'text-red-300' : 'text-gray-500'"
          :role="errorText ? 'alert' : undefined"
        >{{ errorText ?? statusText }}</span>
      </span>
      <input
        type="checkbox"
        role="switch"
        class="chime-toggle shrink-0"
        aria-label="Baby monitor"
        :checked="enabled"
        :disabled="family.busy.value"
        @change="toggle"
      >
    </label>

    <div v-if="removed" class="rounded-2xl bg-gray-800/70 border border-gray-700/60 p-4 mt-4" data-testid="set-up-again">
      <p class="text-sm">This device was removed from its family, or another one took its place. Nobody can watch it.</p>
      <button class="control-button w-full text-sm mt-3" :disabled="settingUpAgain" @click="setUpAgain">
        {{ settingUpAgain ? 'Checking…' : 'Set up this device again' }}
      </button>
      <p class="text-xs text-gray-400 mt-2">It starts as a new nursery with no phones. You can then add it to a family.</p>
    </div>
    <p v-if="setUpError" class="text-sm text-red-300 mt-3" role="alert">{{ setUpError }}</p>

    <template v-if="family.credential.value && enabled && !removed">
      <button class="control-button w-full text-sm mt-4" @click="emit('flip-camera')">
        Use {{ cameraFacing === 'user' ? 'back' : 'front' }} camera
      </button>

      <div v-if="devices.cameras.value.length > 1 || devices.microphones.value.length > 1" class="mt-3 space-y-2">
        <label v-if="devices.cameras.value.length > 1" class="block text-xs text-gray-400">
          Camera
          <select
            class="mt-1 block w-full rounded-lg bg-gray-800 px-3 py-2 text-sm text-white"
            :value="devices.cameraId.value ?? ''"
            @change="devices.selectCamera(($event.target as HTMLSelectElement).value || null)"
          >
            <option value="">Automatic</option>
            <option v-for="(device, index) in devices.cameras.value" :key="device.deviceId" :value="device.deviceId">
              {{ deviceLabel(device, index, 'Camera') }}
            </option>
          </select>
        </label>
        <label v-if="devices.microphones.value.length > 1" class="block text-xs text-gray-400">
          Microphone
          <select
            class="mt-1 block w-full rounded-lg bg-gray-800 px-3 py-2 text-sm text-white"
            :value="devices.microphoneId.value ?? ''"
            @change="devices.selectMicrophone(($event.target as HTMLSelectElement).value || null)"
          >
            <option value="">Automatic</option>
            <option v-for="(device, index) in devices.microphones.value" :key="device.deviceId" :value="device.deviceId">
              {{ deviceLabel(device, index, 'Microphone') }}
            </option>
          </select>
        </label>
      </div>

      <button class="control-button w-full text-sm mt-2" @click="togglePreview">
        {{ previewing ? 'Close camera preview' : 'Preview camera and microphone' }}
      </button>
      <video v-if="previewing" ref="previewVideo" class="w-full aspect-video object-cover rounded-xl bg-black mt-3" autoplay muted playsinline />
    </template>

    <NurseryManager v-if="family.credential.value?.role === 'owner'" :credential="family.credential.value as DeviceCredential" />

    <!-- Not on a parent's phone: it is already in a family as a viewer. -->
    <JoinFamily v-if="!removed && (!family.credential.value || family.credential.value.role === 'monitor')" :prepare="turnOn" />
  </div>
</template>

<style scoped>
/* Two lines kept for the status or an error, whichever is showing. */
.monitor-status {
  @apply text-xs mt-1;
  min-height: 2rem;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
</style>

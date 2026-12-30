<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { DeviceCredential, MonitorConnectionState } from '../../types/monitor'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import { useMonitorCredential } from '../../composables/useMonitorCredential'
import { useMonitorDevices } from '../../composables/useMonitorDevices'
import { writeNurseryChoice, type NurseryChoice } from '../../composables/useNurseries'
import { useNurseryIdentity } from '../../composables/useNurseryIdentity'
import { AlreadyInFamilyError } from '../../utils/alreadyInFamily'
import { asksAgain, shouldUseHomeScreen } from '../../utils/capturePermission'
import { getNurseryClaimState, MonitorApiError } from '../../utils/monitorApi'
import type { CaptureCheck, NurseryStatus } from '../../utils/nurseryStatus'
import CaptureNotice from '../CaptureNotice.vue'
import NurseryNameForm from '../monitor/NurseryNameForm.vue'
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
  status?: NurseryStatus | null
  /** The camera and microphone may not open by themselves. */
  needsCapture?: boolean
  captureFailed?: boolean
  /** Nothing is known to be wrong, but they may still need somebody to tap Allow. */
  captureCheck?: CaptureCheck | null
  captureHelp?: string | null
}>()

const emit = defineEmits<{
  'update-enabled': [enabled: boolean]
  'flip-camera': []
  'allow-capture': []
  'check-capture': []
  /** The steps in Safari are on screen, or gone. */
  'capture-steps': [open: boolean]
  'preview-camera': [element: HTMLVideoElement]
  'stop-camera-preview': []
}>()

const family = useMonitorFamily()
const identity = useNurseryIdentity()
/** It has an identity, and it isn't one made only to show a code. */
const isSetUp = computed(() => Boolean(family.credential.value) && !identity.unfinished.value)
const credentials = useMonitorCredential()
const devices = useMonitorDevices()
const deviceLabel = (device: MediaDeviceInfo, index: number, kind: string): string => device.label || `${kind} ${index + 1}`
const previewing = ref(false)
const previewVideo = ref<HTMLVideoElement | null>(null)

// The status line under the switch doubles as the error line, so an error
// coming and going swaps text in place instead of pushing the controls down.
// A missing permission is said in our words, with the button to fix it.
const errorText = computed(() => family.error.value || (props.needsCapture ? null : props.publisherError) || null)
const statusText = computed(() => {
  if (!props.enabled) return 'Off'
  // The rest is in the box below, whole.
  if (props.status && props.captureCheck) return props.status.title
  if (props.status) return `${props.status.title.replace(/…$/, '')}. ${props.status.detail}`
  return `${props.state}${props.viewerCount ? ` · ${props.viewerCount} watching` : ''}`
})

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
let madeHere = false
const setUp = async (): Promise<boolean> => {
  madeHere = false
  if (family.credential.value) return true
  try {
    madeHere = await family.initialize()
    return true
  } catch {
    return false
  }
}

// Permission is asked for now, while somebody is here to tap Allow.
const turnOn = async (): Promise<boolean> => {
  const isNew = !family.credential.value
  if (!await setUp()) return false
  if (isNew || !props.enabled || props.needsCapture) emit('allow-capture')
  if (!props.enabled) emit('update-enabled', true)
  return true
}

// With nothing saved here, this may be a new nursery or one whose setup the
// browser lost. Starting a new one unasked would leave the family's phones
// watching a room this device is no longer in, so somebody has to say which.
const choosing = ref(false)
const homeScreenFirst = shouldUseHomeScreen()
const overnight = asksAgain()
const joinFamily = ref<InstanceType<typeof JoinFamily> | null>(null)
const startNew = async (): Promise<void> => {
  if (!await turnOn()) return
  // One left over from a code that was never used will do.
  identity.setUnfinished(false)
  choosing.value = false
  confirmingNew.value = false
  await family.refresh()
}
const reconnect = async (): Promise<void> => {
  confirmingNew.value = false
  await joinFamily.value?.start()
}
// The code needs an identity to show it. That alone makes no nursery anybody
// meant to have, so the question stays until this device has joined. One that
// another tab set up is as finished as it was there.
const prepareCode = async (): Promise<boolean> => {
  if (!await turnOn()) return false
  if (madeHere) identity.setUnfinished(true)
  else identity.recheckUnfinished()
  return true
}
const undecided = computed(() => !isSetUp.value && (choosing.value || props.enabled) && !joinFamily.value?.busy)
// A family with another room can answer "No" to that and end up with two
// families without noticing, so a new one is asked about once more.
const confirmingNew = ref(false)
const separateHeading = ref<HTMLElement | null>(null)
const askAboutNew = async (): Promise<void> => {
  confirmingNew.value = true
  await nextTick()
  separateHeading.value?.focus()
}
const asksWhich = computed(() => undecided.value && !confirmingNew.value)

const toggle = async (event: Event): Promise<void> => {
  const enabled = (event.target as HTMLInputElement).checked
  if (enabled && !isSetUp.value) {
    ;(event.target as HTMLInputElement).checked = false
    choosing.value = true
    return
  }
  emit('update-enabled', enabled)
  if (!enabled) return
  emit('allow-capture')
  await family.refresh()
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

/** `useThis`: and straight on to a code, which a phone still has to scan and confirm. */
const setUpAgain = async (useThis = false): Promise<void> => {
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
    if (useThis) {
      await nextTick()
      void reconnect()
    }
  } catch (cause) {
    if (cause instanceof AlreadyInFamilyError) {
      family.forget()
      removed.value = false
      identity.recheckUnfinished()
      void identity.refresh()
      setUpError.value = 'This device was already set up again in another tab, so nothing was cleared. Use that tab, or reload this page.'
      return
    }
    setUpError.value = 'Could not clear the old setup from this device. Try again.'
  } finally {
    settingUpAgain.value = false
  }
}

// A parent's phone, in the light's settings: its rooms are on their own page.
const see = (room: NurseryChoice): void => {
  if (family.credential.value) writeNurseryChoice(family.credential.value.deviceId, room)
  void navigateTo('/monitor/')
}

watch(() => props.publisherError, error => { if (error) void checkRemoved() })
onMounted(() => {
  void devices.refresh()
  void identity.refresh()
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

    <NurseryNameForm v-if="isSetUp && family.credential.value?.role === 'monitor' && !removed" />

    <label class="flex items-center justify-between gap-4 cursor-pointer">
      <span class="min-w-0">
        <span class="block text-sm font-medium">Monitor</span>
        <span
          class="monitor-status"
          :class="errorText ? 'text-red-300' : enabled && status?.tone === 'attention' ? 'text-amber-300' : 'text-gray-400'"
          :role="errorText ? 'alert' : undefined"
        >{{ errorText ?? statusText }}</span>
      </span>
      <input
        type="checkbox"
        role="switch"
        class="chime-toggle shrink-0"
        aria-label="Baby monitor"
        :checked="enabled && isSetUp"
        :disabled="family.busy.value"
        @change="toggle"
      >
    </label>

    <div v-if="undecided && confirmingNew && !removed" class="rounded-2xl bg-gray-800/70 border border-gray-700/60 p-4 mt-4" role="group" aria-labelledby="separate-family-heading" data-testid="separate-family">
      <p id="separate-family-heading" ref="separateHeading" tabindex="-1" class="font-medium outline-none">Do your phones already watch another room?</p>
      <p class="text-sm text-gray-300 mt-2">Then add this one to your family. Setting it up as new starts a separate family, and phones that watch your other rooms won't see it.</p>
      <button class="set-up-primary mt-3" :disabled="family.busy.value" @click="reconnect">Add to my family</button>
      <button class="control-button w-full text-sm mt-3" :disabled="family.busy.value" @click="startNew">No, this is our first nursery</button>
      <button class="block mx-auto mt-1 px-4 min-h-[44px] text-sm text-blue-300" :disabled="family.busy.value" @click="confirmingNew = false">Back</button>
    </div>

    <div v-if="asksWhich && !removed" class="rounded-2xl bg-gray-800/70 border border-gray-700/60 p-4 mt-4" data-testid="set-up-choice">
      <p class="font-medium">Has this nursery been set up before?</p>
      <p v-if="overnight" class="text-sm text-amber-200 mt-2">{{ overnight }}</p>
      <div v-else-if="homeScreenFirst" class="text-sm text-amber-200 mt-2 space-y-2">
        <p>The RiseLight iPad app is the most reliable: it keeps this setup and asks for the camera only once. If you have it, set up there instead.</p>
        <p>Without it, stay in Safari. After setting up, RiseLight shows how to set Camera and Microphone to Allow. Otherwise Safari asks again when a parent starts watching, and so does the Home Screen version.</p>
        <p>Safari can erase this setup after 7 days without a tap here.</p>
      </div>
      <button class="control-button w-full text-sm mt-3" :disabled="family.busy.value" @click="reconnect">Yes, reconnect it</button>
      <p class="text-xs text-gray-400 mt-1">You'll scan a code with an owner's or admin's phone, and choose which nursery this is.</p>
      <button class="control-button w-full text-sm mt-3" :disabled="family.busy.value" @click="askAboutNew">No, set up a new nursery</button>
      <p class="text-xs text-gray-400 mt-1">It starts with no phones. You link one next.</p>
    </div>

    <p v-if="overnight && enabled && isSetUp && !removed" class="rounded-2xl border border-amber-700/50 bg-amber-900/30 p-4 mt-4 text-sm text-amber-200" data-testid="asks-again">{{ overnight }}</p>

    <div v-if="needsCapture && enabled && isSetUp && !removed" class="rounded-2xl border p-4 mt-4" :class="captureCheck ? 'bg-gray-800/70 border-gray-700/60 text-gray-200' : 'bg-amber-900/30 border-amber-700/50 text-amber-200'" data-testid="allow-capture">
      <!-- Why this browser asks again stands above already. -->
      <CaptureNotice :failed="captureFailed" :check="captureCheck" :help="captureCheck && overnight ? null : captureHelp" @allow="emit('allow-capture')" @check="emit('check-capture')" @steps="open => emit('capture-steps', open)" />
    </div>

    <div v-if="removed" class="rounded-2xl bg-gray-800/70 border border-gray-700/60 p-4 mt-4" data-testid="set-up-again">
      <p class="font-medium break-words">This browser no longer sends {{ identity.name.value ?? 'its room' }}</p>
      <p class="text-sm mt-1">Another browser or device took its place, or it was removed. Nobody can watch through this one.</p>
      <p class="text-sm mt-1">If RiseLight is open in your other browser, close this one.</p>
      <button class="set-up-primary mt-3" :disabled="settingUpAgain" @click="setUpAgain()">{{ settingUpAgain ? 'Checking…' : 'OK' }}</button>
      <button class="control-button w-full text-sm mt-3" :disabled="settingUpAgain" @click="setUpAgain(true)">Use this one instead</button>
      <p class="text-xs text-gray-400 mt-2">It shows a code for an owner’s or admin’s phone to scan.</p>
    </div>
    <p v-if="setUpError" class="text-sm text-red-300 mt-3" role="alert">{{ setUpError }}</p>

    <template v-if="isSetUp && enabled && !removed">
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

    <NurseryManager v-if="family.credential.value?.role === 'owner'" :credential="family.credential.value as DeviceCredential" @see="see" @leave="navigateTo('/monitor/')" />

    <!-- Not on a parent's phone: it is already in a family as a viewer. -->
    <JoinFamily ref="joinFamily" v-if="!removed && (!family.credential.value || family.credential.value.role === 'monitor')" :prepare="prepareCode" />
  </div>
</template>

<style scoped>
.set-up-primary { @apply w-full bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50; min-height: 48px; }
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

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { DeviceCredential, MonitorConnectionState } from '../../types/monitor'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import { useMonitorCredential } from '../../composables/useMonitorCredential'
import { useMonitorDevices } from '../../composables/useMonitorDevices'
import { writeNurseryChoice, type NurseryChoice } from '../../composables/useNurseries'
import { deviceHere } from '../../composables/useStartPage'
import { useNurseryIdentity } from '../../composables/useNurseryIdentity'
import { AlreadyInFamilyError } from '../../utils/alreadyInFamily'
import { asksAgain } from '../../utils/capturePermission'
import { getNurseryClaimState, MonitorApiError } from '../../utils/monitorApi'
import type { CaptureCheck, NurseryStatus } from '../../utils/nurseryStatus'
import CaptureNotice from '../CaptureNotice.vue'
import NurseryNameForm from '../monitor/NurseryNameForm.vue'
import NurseryManager from '../monitor/NurseryManager.vue'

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
  /** On to the screen that sets this device up. */
  'set-up': []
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
  const notice = props.status?.notice ? ` ${props.status.notice}` : ''
  // The rest is in the box below, whole.
  if (props.status && props.captureCheck) return props.status.title + (notice && `.${notice}`)
  if (props.status) return `${props.status.title.replace(/…$/, '')}. ${props.status.detail}${notice}`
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

const inApp = Capacitor.isNativePlatform()
const overnight = asksAgain()
const mayBeNursery = computed(() => !family.credential.value || family.credential.value.role === 'monitor')

const toggle = async (event: Event): Promise<void> => {
  const enabled = (event.target as HTMLInputElement).checked
  if (enabled && !isSetUp.value) {
    ;(event.target as HTMLInputElement).checked = false
    if (mayBeNursery.value) emit('set-up')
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
/** No monitor here, and none that somebody still counts on. */
const isOnlyLight = computed(() => !isSetUp.value && mayBeNursery.value && !props.enabled && !removed.value)
const watching = ref(false)
const device = deviceHere()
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
    // On its way to a code it stays on: until that comes to something, nobody can watch.
    if (useThis) emit('set-up')
    else emit('update-enabled', false)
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
  void identity.catchUp()
})
onBeforeUnmount(() => {
  emit('stop-camera-preview')
})
</script>

<template>
  <div class="settings-section">
    <template v-if="isOnlyLight">
      <p class="text-sm text-gray-300">An extra for your night light. See and hear the room from your iPhone.</p>
      <button class="choice" :disabled="family.busy.value" @click="emit('set-up')">
        <span class="choice__name">Set up this room</span>
        <span class="choice__detail">This {{ device }} stays with your child. We’ll ask for the camera and microphone, then show a code for your phone.</span>
      </button>
      <button class="choice" :aria-expanded="watching" @click="watching = !watching">
        <span class="choice__name">Watch a room on iPhone</span>
        <span class="choice__detail">For the phone you keep with you.</span>
      </button>
      <div v-if="watching" class="mt-3 px-4 text-sm text-gray-300" data-testid="watch-steps">
        <ol class="list-decimal space-y-2 pl-5">
          <li>In your child’s room, tap <b>Set up this room</b> on the device that stays there.</li>
          <li>Open the RiseLight app on your iPhone and choose <b>Watch a room</b>.</li>
          <li>Scan the code from the room.</li>
        </ol>
        <NuxtLink to="/link/" class="watch-here">Watch on this {{ device }} instead</NuxtLink>
      </div>
    </template>
    <p v-else class="text-xs text-gray-500 mb-4">Secure live video and audio while RiseLight stays open in the nursery.</p>

    <NurseryNameForm v-if="isSetUp && family.credential.value?.role === 'monitor' && !removed" />

    <label v-if="!isOnlyLight" class="flex items-center justify-between gap-4 cursor-pointer">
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
        :checked="enabled"
        :disabled="family.busy.value"
        @change="toggle"
      >
    </label>

    <div v-if="!isOnlyLight && !isSetUp && mayBeNursery && !removed" class="rounded-2xl bg-gray-800/70 border border-gray-700/60 p-4 mt-4" data-testid="not-set-up">
      <p class="font-medium text-amber-300">Not set up in this {{ inApp ? 'app' : 'browser' }}</p>
      <p class="text-sm text-gray-300 mt-1">Nobody can watch through it. Each browser, and the app, needs its own setup. Your rooms and phones stay.</p>
      <button class="control-button set-up-primary mt-3" :disabled="family.busy.value" @click="emit('set-up')">Set up baby monitor</button>
      <p v-if="enabled" class="text-sm text-gray-300 mt-3">Only need the light? Turn Monitor off above.</p>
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
      <button class="control-button set-up-primary mt-3" :disabled="settingUpAgain" @click="setUpAgain()">{{ settingUpAgain ? 'Checking…' : 'OK' }}</button>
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

    <template v-if="isSetUp && !removed && family.credential.value?.role === 'monitor'">
      <h3 class="settings-section__heading mt-8">Join your family's other rooms</h3>
      <p class="text-xs text-gray-400 leading-relaxed">Already watch another room? This shows a code. Scan it with the phone you watch on. The same phones can then watch this one.</p>
      <button class="control-button w-full text-sm mt-3" @click="emit('set-up')">Add to an existing family</button>
    </template>
  </div>
</template>

<style scoped>
.choice { @apply mt-3 block w-full rounded-2xl border border-gray-700/60 bg-gray-800/70 px-4 py-4 text-left transition-colors hover:bg-gray-700/70 disabled:opacity-60; }
.choice__name { @apply block font-medium; }
.choice__detail { @apply mt-1 block text-sm text-gray-300; }
.watch-here { @apply mt-2 flex items-center text-blue-300 underline underline-offset-4; min-height: 44px; }
.set-up-primary { @apply w-full px-4 bg-blue-600 hover:bg-blue-500 text-sm disabled:opacity-50; min-height: 48px; }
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

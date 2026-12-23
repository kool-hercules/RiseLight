<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { MonitorConnectionState } from '../types/monitor'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { useMonitorDevices } from '../composables/useMonitorDevices'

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
const devices = useMonitorDevices()
const deviceLabel = (device: MediaDeviceInfo, index: number, kind: string): string => device.label || `${kind} ${index + 1}`
let poll: ReturnType<typeof setInterval> | null = null
const previewing = ref(false)
const copied = ref(false)

// For a parent device that can't scan, such as a laptop: open the link in
// that device's browser. It is the same one-time, five-minute invitation.
const copyInvite = async (): Promise<void> => {
  const link = family.invite.value?.qrPayload
  if (!link) return
  await navigator.clipboard.writeText(link)
  copied.value = true
  setTimeout(() => { copied.value = false }, 3000)
}
const previewVideo = ref<HTMLVideoElement | null>(null)

const togglePreview = async (): Promise<void> => {
  previewing.value = !previewing.value
  if (!previewing.value) {
    emit('stop-camera-preview')
    return
  }
  await nextTick()
  if (previewVideo.value) emit('preview-camera', previewVideo.value)
}

const toggle = async (event: Event): Promise<void> => {
  const enabled = (event.target as HTMLInputElement).checked
  if (enabled && !family.credential.value) {
    try {
      await family.initialize('Nursery')
    } catch {
      ;(event.target as HTMLInputElement).checked = false
      return
    }
  }
  emit('update-enabled', enabled)
  if (enabled) await family.refresh()
}

onMounted(async () => {
  void devices.refresh()
  await family.loadCredential()
  await family.refresh()
  // Only poll while someone may be joining: an unexpired invitation is on
  // screen or a request awaits approval. Otherwise every tick would wake the
  // database and query LiveKit for nothing.
  poll = setInterval(() => {
    const inviteOpen = Boolean(family.invite.value && !family.inviteExpired.value)
    if (inviteOpen || family.pending.value.length > 0) void family.refresh()
  }, 5000)
})
onBeforeUnmount(() => {
  if (poll) clearInterval(poll)
  emit('stop-camera-preview')
})
</script>

<template>
  <section class="mb-6 monitor-settings">
    <h3 class="text-sm font-medium mb-1">Baby monitor</h3>
    <p class="text-xs text-gray-500 mb-3">Secure live video and audio while RiseLight stays open in the nursery.</p>

    <label class="flex items-center justify-between gap-4 cursor-pointer">
      <span>
        <span class="block text-sm font-medium">Monitor</span>
        <span class="block text-xs text-gray-500 mt-1">
          {{ enabled ? `${state}${viewerCount ? ` · ${viewerCount} watching` : ''}` : 'Off' }}
        </span>
      </span>
      <input type="checkbox" role="switch" class="chime-toggle shrink-0" :checked="enabled" :disabled="family.busy.value" @change="toggle">
    </label>

    <p v-if="family.error.value || publisherError" class="text-xs text-red-300 mt-3" role="alert">
      {{ family.error.value || publisherError }}
    </p>

    <NuxtLink to="/monitor/" class="block text-center text-sm text-blue-300 mt-4">Join a family monitor on this device</NuxtLink>

    <template v-if="family.credential.value && enabled">
      <div class="flex gap-2 mt-4">
        <button class="control-button flex-1 text-sm" :disabled="family.busy.value" @click="family.makeInvite">
          Invite family
        </button>
        <button class="control-button flex-1 text-sm" @click="emit('flip-camera')">
          Use {{ cameraFacing === 'user' ? 'back' : 'front' }} camera
        </button>
      </div>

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

      <div v-if="family.inviteQr.value && !family.inviteExpired.value" class="mt-4 rounded-xl bg-white p-3 text-center text-gray-900">
        <img :src="family.inviteQr.value" alt="One-time family pairing QR code" class="mx-auto w-52 h-52">
        <p class="text-xs mt-2">Point the parent phone's camera at this code and open the link. Works once, for five minutes.</p>
        <p class="text-xs mt-1 font-medium tabular-nums" role="timer">Expires in {{ family.inviteCountdown.value }}</p>
        <button v-if="family.invite.value" class="mt-2 text-xs underline" @click="copyInvite">
          {{ copied ? 'Link copied' : 'Can\'t scan? Copy the invite link' }}
        </button>
      </div>
      <div v-else-if="family.inviteExpired.value" class="mt-4 rounded-xl bg-gray-800 p-3 text-center">
        <p class="text-sm" role="status">Code expired</p>
        <button class="control-button mt-2 text-sm" :disabled="family.busy.value" @click="family.makeInvite">New code</button>
      </div>

      <div v-if="family.pending.value.length" class="mt-4 space-y-2">
        <h4 class="text-xs uppercase tracking-wide text-gray-500">Waiting for approval</h4>
        <div v-for="request in family.pending.value" :key="request.id" class="rounded-lg bg-gray-800 p-3">
          <div class="text-sm">{{ request.displayName }}</div>
          <div class="font-mono text-lg tracking-widest my-2">{{ request.fingerprint }}</div>
          <div class="flex gap-2">
            <button class="control-button flex-1 text-sm disabled:opacity-50" :disabled="family.isDeciding(request.id)" @click="family.decide(request.id, 'approve')">Approve</button>
            <button class="rounded-lg bg-red-900/60 px-3 text-sm disabled:opacity-50" :disabled="family.isDeciding(request.id)" @click="family.decide(request.id, 'reject')">Reject</button>
          </div>
        </div>
      </div>

      <div v-if="family.devices.value.length" class="mt-4 space-y-2">
        <h4 class="text-xs uppercase tracking-wide text-gray-500">Authorized viewers</h4>
        <div v-for="device in family.devices.value" :key="device.id" class="flex items-center gap-3 rounded-lg bg-gray-800/70 p-3">
          <span class="w-2 h-2 rounded-full" :class="device.online ? 'bg-green-400' : 'bg-gray-600'" />
          <span class="flex-1 min-w-0">
            <span class="block text-sm truncate">{{ device.displayName }}</span>
            <span class="block text-xs text-gray-500">{{ device.role }}</span>
          </span>
          <button
            v-if="!device.current && !device.revokedAt && device.canRevoke !== false"
            class="text-xs text-red-300 disabled:opacity-50"
            :disabled="family.busy.value"
            @click="family.revoke(device.id)"
          >
            Revoke
          </button>
        </div>
      </div>

    </template>
  </section>
</template>

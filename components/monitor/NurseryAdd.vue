<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { BrowserQRCodeReader, type IScannerControls } from '@zxing/browser'
import type { DeviceCredential, NurseryClaimStatus } from '../../types/monitor'
import { useNurseries } from '../../composables/useNurseries'
import { getNurseryClaimStatus, MonitorApiError, redeemNurseryClaim } from '../../utils/monitorApi'
import { parseNurseryClaim } from '../../utils/monitorSecurity'

// An owner's or admin's phone adds the nursery device whose code it scans, as
// a new room or in place of one whose device was lost or swapped.

const props = defineProps<{
  credential: DeviceCredential | null
  /** The code from a link this page was opened with. */
  claim: string | null
}>()

const POLL_MS = 2000
const NEW_ROOM = ''

const nurseries = useNurseries()
const rooms = computed(() => nurseries.list.value?.nurseries ?? [])
const step = ref<'closed' | 'scan' | 'name' | 'waiting' | 'done'>('closed')
const code = ref<string | null>(null)
const pasted = ref('')
const name = ref('')
const replaces = ref(NEW_ROOM)
const fingerprint = ref('')
const busy = ref(false)
const error = ref<string | null>(null)
const added = ref('')
const scanVideo = ref<HTMLVideoElement | null>(null)
const scanning = ref(false)
let scanner: IScannerControls | null = null
let poll: ReturnType<typeof setTimeout> | null = null
// Bumped when the attempt is left, so a late answer or camera is dropped.
let attempt = 0

const stopScan = (): void => {
  scanner?.stop()
  scanner = null
  scanning.value = false
}
const reset = (): void => {
  attempt += 1
  if (poll) clearTimeout(poll)
  poll = null
  stopScan()
  error.value = null
  busy.value = false
}
const open = (): void => {
  reset()
  code.value = null
  pasted.value = ''
  name.value = ''
  replaces.value = NEW_ROOM
  step.value = 'scan'
}
const close = (): void => {
  reset()
  step.value = 'closed'
}

const useCode = (payload: string): void => {
  const parsed = parseNurseryClaim(payload)
  if (!parsed) {
    error.value = 'That is not a nursery code. On the new nursery, open Settings > Nurseries > Add to an existing family.'
    return
  }
  stopScan()
  error.value = null
  code.value = parsed
  step.value = 'name'
}

const scan = async (): Promise<void> => {
  error.value = null
  scanning.value = true
  const mine = attempt
  await nextTick()
  if (!scanVideo.value) return
  try {
    const reader = new BrowserQRCodeReader(undefined, { delayBetweenScanAttempts: 250 })
    const controls = await reader.decodeFromVideoDevice(undefined, scanVideo.value, result => {
      if (result && scanning.value) useCode(result.getText())
    })
    if (mine !== attempt || !scanning.value) controls.stop()
    else scanner = controls
  } catch {
    if (mine !== attempt) return
    stopScan()
    error.value = 'Could not open the camera. Copy the link on the nursery and paste it here instead.'
  }
}

const finish = (status: NurseryClaimStatus['status']): void => {
  if (status === 'approved') {
    step.value = 'done'
    void nurseries.refresh(props.credential as DeviceCredential).catch(() => undefined)
    return
  }
  code.value = null
  step.value = 'scan'
  error.value = status === 'rejected' ? 'The nursery turned this down.' : 'The nursery did not answer in time. Make a new code there.'
}

const watchDecision = (requestId: string, mine: number): void => {
  poll = setTimeout(async () => {
    poll = null
    try {
      const { status } = await getNurseryClaimStatus(requestId, props.credential as DeviceCredential)
      if (mine !== attempt) return
      error.value = null
      if (status !== 'pending') return finish(status)
    } catch (cause) {
      if (mine !== attempt) return
      if (cause instanceof MonitorApiError && [401, 403, 404].includes(cause.status)) {
        error.value = cause.message
        return
      }
      error.value = 'No connection. Still waiting for the nursery…'
    }
    watchDecision(requestId, mine)
  }, POLL_MS)
}

const submit = async (): Promise<void> => {
  if (!props.credential || !code.value || busy.value) return
  const mine = attempt
  busy.value = true
  error.value = null
  const replaced = rooms.value.find(room => room.id === replaces.value)
  try {
    const request = await redeemNurseryClaim(
      code.value, replaced ? { replaceNurseryId: replaced.id } : { displayName: name.value }, props.credential as DeviceCredential)
    if (mine !== attempt) return
    added.value = replaced?.displayName ?? name.value.trim()
    fingerprint.value = request.fingerprint
    step.value = 'waiting'
    watchDecision(request.requestId, mine)
  } catch (cause) {
    if (mine !== attempt) return
    error.value = cause instanceof Error ? cause.message : 'Could not add this nursery'
    // Used up or expired: it has to start from a new code.
    if (cause instanceof MonitorApiError && cause.status === 410) step.value = 'scan'
  } finally {
    if (mine === attempt) busy.value = false
  }
}

watch(() => props.claim, claim => {
  if (!claim) return
  open()
  useCode(claim)
}, { immediate: true })

onBeforeUnmount(reset)
</script>

<template>
  <div class="mt-3" data-testid="nursery-add">
    <button v-if="step === 'closed'" class="control-button w-full" @click="open">Add a nursery</button>

    <div v-else class="rounded-xl bg-white/10 p-4" role="group" aria-label="Add a nursery">
      <template v-if="step === 'scan'">
        <p class="text-sm text-white/70 mb-3">On the new nursery device, open Settings &gt; Nurseries and tap <strong>Add to an existing family</strong>. Then scan the code it shows.</p>
        <video v-if="scanning" ref="scanVideo" class="w-full rounded-xl bg-black aspect-square object-cover" muted playsinline aria-label="QR scanner preview" />
        <button v-if="!scanning" class="control-button w-full" @click="scan">Scan the nursery's code</button>
        <button v-else class="control-button w-full mt-3" @click="stopScan">Stop scanning</button>
        <details class="mt-3 text-sm text-white/60">
          <summary class="add-row">Paste the link instead</summary>
          <textarea v-model="pasted" class="add-input h-20" aria-label="Nursery link" />
          <button class="control-button w-full mt-2" :disabled="!pasted.trim()" @click="useCode(pasted)">Continue</button>
        </details>
      </template>

      <form v-else-if="step === 'name'" @submit.prevent="submit">
        <template v-if="rooms.length">
          <label class="block text-sm mb-1" for="nursery-as">Add it as</label>
          <select id="nursery-as" v-model="replaces" class="add-input mb-3">
            <option :value="NEW_ROOM">A new nursery</option>
            <option v-for="room in rooms" :key="room.id" :value="room.id">The new device for {{ room.displayName }}</option>
          </select>
        </template>
        <template v-if="replaces === NEW_ROOM">
          <label class="block text-sm mb-1" for="nursery-name">Name this nursery</label>
          <input id="nursery-name" v-model="name" class="add-input" maxlength="40" required placeholder="Leo's room" autocomplete="off">
        </template>
        <p v-else class="text-sm text-amber-200">The device in that room now stops being its monitor as soon as the new one approves.</p>
        <button type="submit" class="control-button w-full mt-3" :disabled="busy">{{ busy ? 'Asking…' : 'Ask the nursery' }}</button>
      </form>

      <div v-else-if="step === 'waiting'" class="text-center" role="status">
        <p class="text-sm text-white/70">Approve it on the nursery device, if it shows this number:</p>
        <p class="font-mono text-3xl tracking-widest my-3">{{ fingerprint }}</p>
      </div>

      <div v-else class="text-center" role="status">
        <p class="font-medium break-words">{{ added }} is in your family now</p>
        <p class="text-sm text-white/70 mt-1">Open it once to check the picture and sound before you rely on it.</p>
      </div>

      <p v-if="error" class="text-red-300 text-sm mt-3" role="alert">{{ error }}</p>
      <button class="add-row w-full text-sm mt-2" @click="close">{{ step === 'done' ? 'Done' : step === 'waiting' ? 'Stop waiting' : 'Cancel' }}</button>
    </div>
  </div>
</template>

<style scoped>
.add-input { @apply w-full rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-base text-white outline-none focus:border-blue-400; }
.add-row { min-height: 44px; display: flex; align-items: center; justify-content: center; cursor: pointer; }
</style>

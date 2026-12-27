<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { BrowserQRCodeReader, type IScannerControls } from '@zxing/browser'
import type { DeviceCredential, NurseryClaimStatus } from '../../types/monitor'
import { useNurseries } from '../../composables/useNurseries'
import { decideNurseryClaim, getNurseryClaimStatus, getUnfinishedNurseryClaim, MonitorApiError, redeemNurseryClaim } from '../../utils/monitorApi'
import { parseNurseryClaim } from '../../utils/monitorSecurity'
import { nurseryNameIn } from '../../utils/nurseryNames'
import { presenceLabel } from '../../utils/nurseryStatus'

// An owner's or admin's phone adds the nursery device whose code it scans, as
// a new room or in place of one whose device was lost or swapped. A nursery
// device can add and remove people, so after it approves, this phone has the
// last word. Codes are only taken by scanning: a link could come from anyone.

const props = defineProps<{
  credential: DeviceCredential | null
  /** Straight to scanning, without the button. */
  startOpen?: boolean
}>()
const emit = defineEmits<{ closed: [] }>()

const POLL_MS = 2000
// How many polls the confirmation's own answer gets: longer than the server
// spends closing the old room (rooms.ts), and only that answer says if it did.
const POLLS_TO_WAIT = 7
const NEW_ROOM = ''

const nurseries = useNurseries()
const rooms = computed(() => nurseries.list.value?.nurseries ?? [])
const step = ref<'closed' | 'scan' | 'name' | 'waiting' | 'confirm' | 'done'>('closed')
const code = ref<string | null>(null)
const name = ref('')
/** What the scanned device calls itself, on its own screen. */
const scanned = ref<string | null>(null)
const replaces = ref(NEW_ROOM)
const fingerprint = ref('')
const busy = ref(false)
const error = ref<string | null>(null)
const offline = ref(false)
const added = ref('')
const replacing = ref(false)
/** Turned down here, so finding it added anyway is news. */
const unwanted = ref(false)
/** Added, but the room from before could not be closed. */
const stillOpen = ref(false)
const scanVideo = ref<HTMLVideoElement | null>(null)
const scanning = ref(false)
let scanner: IScannerControls | null = null
let requestId: string | null = null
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
  requestId = null
  unwanted.value = false
  stillOpen.value = false
  offline.value = false
  stopScan()
  error.value = null
  busy.value = false
}
/** With a room: to put another device in it. */
const open = (room = NEW_ROOM): void => {
  reset()
  code.value = null
  name.value = ''
  replaces.value = room
  step.value = 'scan'
}
const close = (): void => {
  reset()
  step.value = 'closed'
  emit('closed')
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
  scanned.value = nurseryNameIn(payload)
  name.value = scanned.value ?? ''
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
    error.value = 'Could not open the camera. Allow camera access for RiseLight, then try again.'
  }
}

const finish = (status: NurseryClaimStatus['status']): void => {
  if (poll) clearTimeout(poll)
  poll = null
  requestId = null
  offline.value = false
  if (status === 'approved') {
    step.value = 'done'
    const refresh = (): void => { void nurseries.refreshNow(props.credential as DeviceCredential | null).catch(() => undefined) }
    refresh()
    // Its camera takes a few seconds to come up in the new room.
    setTimeout(refresh, 6000)
    return
  }
  code.value = null
  step.value = 'scan'
  error.value = status === 'rejected' ? 'The nursery turned this down.' : 'Nobody answered in time. Make a new code on the nursery.'
}

const watchDecision = (id: string, mine: number, waited = 0): void => {
  if (poll) clearTimeout(poll)
  poll = setTimeout(async () => {
    poll = null
    if (busy.value && waited < POLLS_TO_WAIT) return watchDecision(id, mine, waited + 1)
    try {
      const { status } = await getNurseryClaimStatus(id, props.credential as DeviceCredential)
      // Left, or an answer to the confirmation got here first.
      if (mine !== attempt || requestId !== id) return
      offline.value = false
      if (status !== 'confirm' && status !== 'pending') return finish(status)
      // Back to waiting if another device has taken the place of the one that approved.
      step.value = status === 'confirm' ? 'confirm' : 'waiting'
    } catch (cause) {
      if (mine !== attempt || requestId !== id) return
      if (cause instanceof MonitorApiError && [401, 403, 404].includes(cause.status)) {
        error.value = cause.message
        return
      }
      offline.value = true
    }
    watchDecision(id, mine)
  }, POLL_MS)
}

// The last word, and what actually lets the device in (claim_nursery, 0004).
const confirm = async (): Promise<void> => {
  const id = requestId
  if (!props.credential || !id || busy.value) return
  const mine = attempt
  busy.value = true
  error.value = null
  unwanted.value = false
  try {
    const decision = await decideNurseryClaim(id, 'approve', props.credential as DeviceCredential)
    if (mine !== attempt) return
    // Even if a poll heard of the approval first.
    if (decision.status === 'approved') stillOpen.value = decision.disconnected === false
    if (requestId === id && decision.status !== 'confirm') finish(decision.status)
  } catch (cause) {
    if (mine !== attempt || requestId !== id) return
    // The answer got lost, or an earlier one did and this is the second try:
    // look at what happened before calling it a failure.
    const known = await getNurseryClaimStatus(id, props.credential as DeviceCredential).catch(() => null)
    if (mine !== attempt || requestId !== id) return
    if (!known) offline.value = true
    else if (known.status !== 'confirm' && known.status !== 'pending') finish(known.status)
    else error.value = cause instanceof MonitorApiError && cause.status > 0 && cause.status < 500
      ? cause.message
      : 'It was not added. Check the connection and try again.'
  } finally {
    if (mine === attempt) busy.value = false
  }
}

/** Leaves, telling the nursery so it doesn't wait. */
const giveUp = async (): Promise<void> => {
  const id = requestId
  if (!id || !props.credential) return close()
  const credential = props.credential as DeviceCredential
  if (step.value !== 'confirm') {
    // Nothing gets in without this phone's confirmation, so there is nothing to check.
    void decideNurseryClaim(id, 'reject', credential).catch(() => undefined)
    return close()
  }
  if (busy.value) return
  const mine = attempt
  busy.value = true
  error.value = null
  unwanted.value = true
  try {
    await decideNurseryClaim(id, 'reject', credential)
    if (mine === attempt && requestId === id) close()
  } catch {
    if (mine !== attempt || requestId !== id) return
    // An earlier confirmation may have gone through with its answer lost. Never
    // close as if the device was refused without knowing.
    const known = await getNurseryClaimStatus(id, credential).catch(() => null)
    if (mine !== attempt || requestId !== id) return
    if (!known) offline.value = true
    else if (known.status === 'approved') finish('approved')
    else if (known.status === 'rejected' || known.status === 'expired') close()
    else error.value = 'The nursery has not been told yet. It was not added. Check the connection and try again.'
  } finally {
    if (mine === attempt) busy.value = false
  }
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
    replacing.value = Boolean(replaced)
    added.value = replaced?.displayName ?? name.value.trim()
    fingerprint.value = request.fingerprint
    requestId = request.requestId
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

// Closing or reloading the family sheet leaves a request waiting: carry on with it.
onMounted(async () => {
  if (props.startOpen) step.value = 'scan'
  if (!props.credential) return
  const mine = attempt
  const { request } = await getUnfinishedNurseryClaim(props.credential as DeviceCredential).catch(() => ({ request: null }))
  if (!request || mine !== attempt || code.value) return
  stopScan()
  requestId = request.id
  added.value = request.nurseryName
  replacing.value = request.replaces
  fingerprint.value = request.fingerprint
  step.value = request.status === 'confirm' ? 'confirm' : 'waiting'
  watchDecision(request.id, mine)
})
onBeforeUnmount(reset)

defineExpose({ open })
</script>

<template>
  <div class="mt-3" data-testid="nursery-add">
    <button v-if="step === 'closed'" class="control-button w-full" @click="open()">Add a nursery</button>

    <div v-else class="rounded-xl bg-white/10 p-4" role="group" aria-label="Add a nursery">
      <template v-if="step === 'scan'">
        <p class="text-sm text-white/70 mb-3">On the new nursery device, open Settings &gt; Nurseries and tap <strong>Add to an existing family</strong>. Then scan the code it shows.</p>
        <video v-if="scanning" ref="scanVideo" class="w-full rounded-xl bg-black aspect-square object-cover" muted playsinline aria-label="QR scanner preview" />
        <button v-if="!scanning" class="control-button w-full" @click="scan">Scan the nursery's code</button>
        <button v-else class="control-button w-full mt-3" @click="stopScan">Stop scanning</button>
      </template>

      <form v-else-if="step === 'name'" @submit.prevent="submit">
        <p v-if="scanned" class="mb-3">You scanned <strong class="break-words">{{ scanned }}</strong>.</p>
        <template v-if="rooms.length">
          <label class="block text-sm mb-1" for="nursery-as">Add it as</label>
          <select id="nursery-as" v-model="replaces" class="add-input mb-3">
            <option :value="NEW_ROOM">A new nursery</option>
            <option v-for="room in rooms" :key="room.id" :value="room.id">The new device for {{ room.displayName }} ({{ presenceLabel(room, nurseries.stale.value) }})</option>
          </select>
        </template>
        <template v-if="replaces === NEW_ROOM">
          <label class="block text-sm mb-1" for="nursery-name">Name this nursery</label>
          <input id="nursery-name" v-model="name" class="add-input" maxlength="40" required placeholder="Leo's room" autocomplete="off">
        </template>
        <p v-else class="text-sm text-amber-200">The device in that room now stops being its monitor as soon as you confirm the new one.</p>
        <button type="submit" class="control-button w-full mt-3" :disabled="busy">{{ busy ? 'Asking…' : 'Ask the nursery' }}</button>
      </form>

      <div v-else-if="step === 'waiting'" class="text-center" role="status">
        <p class="text-sm text-white/70">Approve it on the nursery device, if it shows this number:</p>
        <p class="font-mono text-3xl tracking-widest my-3">{{ fingerprint }}</p>
        <p class="text-sm text-white/70">Then come back here to confirm.</p>
      </div>

      <div v-else-if="step === 'confirm'" class="text-center" data-testid="nursery-confirm">
        <p class="font-medium break-words" role="status">{{ replacing ? `Use this device for ${added}?` : `Add ${added} to your family?` }}</p>
        <p class="font-mono text-3xl tracking-widest my-3">{{ fingerprint }}</p>
        <p class="text-sm text-amber-200">This device will be able to add and remove people in your family, including you.</p>
        <p class="text-sm text-white/70 mt-2">Confirm only if it is in front of you and shows this number.{{ replacing ? ` The device in ${added} now stops being its monitor.` : '' }}</p>
        <button class="control-button w-full mt-4" :disabled="busy" @click="confirm">{{ busy ? 'Adding…' : 'Confirm' }}</button>
      </div>

      <div v-else-if="unwanted" class="text-center" role="alert" data-testid="nursery-added-anyway">
        <p class="font-medium break-words">{{ added }} was already added</p>
        <p class="text-sm text-amber-200 mt-1">Your earlier confirmation went through, so this device is in your family and can add and remove people.</p>
        <p v-if="!replacing" class="text-sm text-white/70 mt-2">To shut it out, tap Remove next to {{ added }} in the list above.</p>
        <p v-else class="text-sm text-white/70 mt-2">To shut it out, remove {{ added }} in the list above. To keep the room, tap Add a nursery with another device instead, and choose “The new device for {{ added }}”. This one is signed out when you confirm.</p>
      </div>

      <div v-else class="text-center" role="status">
        <p class="font-medium break-words">{{ added }} is in your family now</p>
        <p class="text-sm text-white/70 mt-1">Open it once to check the picture and sound before you rely on it.</p>
      </div>
      <p v-if="step === 'done' && stillOpen" class="text-sm text-amber-200 mt-3" role="alert" data-testid="nursery-still-open">
        {{ replacing
          ? `The old device could not be disconnected yet. A phone already watching ${added} may keep showing it for up to 15 minutes. Turn the old device’s monitor off, and reopen RiseLight on each phone.`
          : `${added} may take up to 15 minutes to connect. To speed it up, turn its monitor off and on.` }}
      </p>

      <p v-if="error || offline" class="text-red-300 text-sm mt-3" role="alert">{{ error ?? 'No connection. Still checking…' }}</p>
      <button class="add-row w-full text-sm mt-2" :disabled="step === 'confirm' && busy" @click="giveUp">{{ step === 'done' ? 'Done' : step === 'waiting' ? 'Stop waiting' : step === 'confirm' ? "Don't add it" : 'Cancel' }}</button>
    </div>
  </div>
</template>

<style scoped>
.add-input { @apply w-full rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-base text-white outline-none focus:border-blue-400; }
.add-row { min-height: 44px; display: flex; align-items: center; justify-content: center; cursor: pointer; }
</style>

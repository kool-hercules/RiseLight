<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { DeviceCredential, NurseryClaimState } from '../../types/monitor'
import { useMonitorCredential } from '../../composables/useMonitorCredential'
import {
  createNurseryClaim, decideNurseryClaim, getNurseries, getNurseryClaimState, MonitorApiError
} from '../../utils/monitorApi'

// Puts this nursery device into a family that already exists: it shows a
// code, an owner's or admin's phone scans it and names the room, and someone
// standing here approves. Afterwards it says whether the camera really came
// up in the new family, because the parents are about to rely on it.

const props = defineProps<{
  /** Turns the monitor on first, if it is off. False if that failed. */
  prepare: () => Promise<boolean>
}>()

const POLL_MS = 2000
/** How long the camera gets to appear in its new room before this says it hasn't. */
const CAMERA_TIMEOUT_MS = 30_000

type View = 'idle' | 'creating' | 'code' | 'expired' | 'request' | 'joining' | 'joined'

const credentials = useMonitorCredential()
const view = ref<View>('idle')
const qr = ref<string | null>(null)
const link = ref('')
const secondsLeft = ref(0)
const pending = ref<NurseryClaimState['pending']>(null)
const deciding = ref(false)
const error = ref<string | null>(null)
const copied = ref(false)
const joined = ref<{ nursery: string; family: string | null } | null>(null)
const camera = ref<'checking' | 'live' | 'missing'>('checking')
let deadline = 0
let disposed = false
let ticker: ReturnType<typeof setInterval> | null = null
let poll: ReturnType<typeof setTimeout> | null = null

const countdown = computed(() => `${Math.floor(secondsLeft.value / 60)}:${String(secondsLeft.value % 60).padStart(2, '0')}`)
const wait = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds))
const message = (cause: unknown, fallback: string): string =>
  cause instanceof MonitorApiError && cause.status > 0 && cause.status < 500 ? cause.message : fallback
const current = (): DeviceCredential | null => {
  const credential = credentials.credential.value as DeviceCredential | null
  return credential?.role === 'monitor' ? credential : null
}

const stopTimers = (): void => {
  if (ticker) clearInterval(ticker)
  if (poll) clearTimeout(poll)
  ticker = poll = null
}

const checkCamera = async (): Promise<void> => {
  camera.value = 'checking'
  const until = Date.now() + CAMERA_TIMEOUT_MS
  while (!disposed && Date.now() < until) {
    const credential = current()
    if (!credential) return
    const list = await getNurseries(credential).catch(() => null)
    if (list?.nurseries.some(item => item.id === credential.monitorId && item.online)) {
      camera.value = 'live'
      return
    }
    await wait(POLL_MS)
  }
  camera.value = 'missing'
}

// The device keeps its ID and secret, so it already belongs to the new family
// on the server. Saving the new IDs makes the publisher move to the new room.
const adopt = async (householdId: string, nursery: { id: string; displayName: string }, family: string | null): Promise<void> => {
  const credential = current()
  if (!credential) return
  stopTimers()
  joined.value = { nursery: nursery.displayName, family }
  pending.value = null
  qr.value = null
  error.value = null
  view.value = 'joined'
  try {
    await credentials.save({ ...credential, householdId, monitorId: nursery.id })
  } catch {
    // The next launch still works with what is stored; only this session
    // may need a nudge to change rooms, which checkCamera notices.
  }
  await checkCamera()
}

/** Reads where the server has this device, and moves with it. True if it has moved. */
const sync = async (): Promise<boolean> => {
  const credential = current()
  if (!credential) return false
  const state = await getNurseryClaimState(credential)
  if (disposed) return false
  if (state.householdId !== credential.householdId || state.nursery.id !== credential.monitorId) {
    void adopt(state.householdId, state.nursery, state.familyName)
    return true
  }
  if (view.value === 'joining' || view.value === 'joined' || view.value === 'creating') return false
  if (state.pending) {
    pending.value = state.pending
    qr.value = null
    view.value = 'request'
  } else if (view.value === 'request' && !deciding.value) {
    pending.value = null
    view.value = 'expired'
  }
  return false
}

const startPolling = (): void => {
  if (poll) clearTimeout(poll)
  poll = setTimeout(async () => {
    poll = null
    await sync().catch(() => undefined)
    if (!disposed && (view.value === 'code' || view.value === 'request')) startPolling()
  }, POLL_MS)
}

const start = async (): Promise<void> => {
  if (view.value === 'creating') return
  stopTimers()
  error.value = null
  pending.value = null
  view.value = 'creating'
  if (!await props.prepare()) {
    view.value = 'idle'
    return
  }
  try {
    const credential = current()
    if (!credential) throw new Error('This is not a nursery device')
    const created = await createNurseryClaim(credential)
    const receivedAt = Date.now()
    const { default: QRCode } = await import('qrcode')
    qr.value = await QRCode.toDataURL(created.qrPayload, { width: 320, margin: 2 })
    link.value = created.qrPayload
    // A little early, so a code is never shown alive after it has died.
    deadline = receivedAt + created.expiresInSeconds * 1000 - 5000
  } catch (cause) {
    error.value = message(cause, 'Could not make a code. Check the connection and try again.')
    view.value = 'idle'
    return
  }
  if (disposed) return
  const tick = (): void => {
    secondsLeft.value = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    if (secondsLeft.value > 0) return
    if (ticker) clearInterval(ticker)
    ticker = null
    if (view.value === 'code') view.value = 'expired'
  }
  view.value = 'code'
  tick()
  ticker = setInterval(tick, 1000)
  startPolling()
}

const decide = async (action: 'approve' | 'reject'): Promise<void> => {
  const credential = current()
  const request = pending.value
  if (!credential || !request || deciding.value) return
  deciding.value = true
  error.value = null
  if (action === 'approve') view.value = 'joining'
  try {
    const result = await decideNurseryClaim(request.id, action, credential)
    if (result.status === 'approved') {
      await adopt(result.householdId, result.nursery, request.familyName)
    } else {
      stopTimers()
      pending.value = null
      view.value = 'idle'
    }
  } catch (cause) {
    if (cause instanceof MonitorApiError && cause.status > 0 && cause.status < 500) {
      error.value = cause.message
      pending.value = null
      stopTimers()
      view.value = 'idle'
    } else if (action === 'approve') {
      await settle()
    } else {
      error.value = 'Could not turn it down. Check the connection and try again.'
    }
  } finally {
    deciding.value = false
  }
}

// The answer to an approval got lost, so it may or may not have gone through.
// Ask until the server says which, and never guess.
const settle = async (): Promise<void> => {
  error.value = 'No answer from the server. Checking whether this device joined…'
  while (!disposed && view.value === 'joining') {
    try {
      if (await sync()) return
      error.value = 'This device did not join. Check the connection and approve again.'
      view.value = 'request'
      startPolling()
      return
    } catch {
      await wait(POLL_MS)
    }
  }
}

const cancel = (): void => {
  stopTimers()
  qr.value = null
  error.value = null
  view.value = 'idle'
}

const copy = async (): Promise<void> => {
  try {
    await navigator.clipboard.writeText(link.value)
    copied.value = true
    setTimeout(() => { copied.value = false }, 3000)
  } catch {
    error.value = 'Could not copy the link. Scan the code instead.'
  }
}

onMounted(async () => {
  if (!current()) return
  await sync().catch(() => undefined)
  if (view.value === 'request') startPolling()
})
onBeforeUnmount(() => {
  disposed = true
  stopTimers()
})
</script>

<template>
  <section class="join" :data-view="view" aria-labelledby="join-family-heading" data-testid="join-family">
    <h3 id="join-family-heading" class="settings-section__heading mt-8">Another room in the same family</h3>

    <div aria-live="polite">
      <template v-if="view === 'idle' || view === 'creating'">
        <p class="join__hint">Already use RiseLight in another nursery? Add this one, and the same phones can switch between them.</p>
        <button class="control-button w-full text-sm mt-3" :disabled="view === 'creating'" @click="start">
          {{ view === 'creating' ? 'Making a code…' : 'Add to an existing family' }}
        </button>
      </template>

      <div v-else-if="view === 'code'" class="join__card join__card--code">
        <img :src="qr ?? ''" alt="One-time code for adding this nursery" class="join__qr">
        <p class="text-sm">On an owner's or admin's phone, open the baby monitor, tap <strong>•••</strong>, then <strong>Add a nursery</strong>, and scan this.</p>
        <p class="text-sm font-medium tabular-nums" role="timer">Expires in {{ countdown }}</p>
        <div class="flex gap-6">
          <button class="join__link" @click="copy">{{ copied ? 'Link copied' : 'Copy the link' }}</button>
          <button class="join__link" @click="cancel">Cancel</button>
        </div>
      </div>

      <div v-else-if="view === 'expired'" class="join__card">
        <p class="font-medium" role="status">Code expired</p>
        <button class="control-button w-full text-sm" @click="start">New code</button>
      </div>

      <div v-else-if="view === 'request' && pending" class="join__card">
        <p class="join__name">Join “{{ pending.familyName }}”?</p>
        <p class="text-sm text-gray-300 break-words max-w-full">
          {{ pending.requestedBy }} wants this device to
          {{ pending.replaces ? `take over “${pending.nurseryName}” from the device there now` : `be “${pending.nurseryName}”` }}.
        </p>
        <p class="font-mono text-3xl tracking-widest tabular-nums">{{ pending.fingerprint }}</p>
        <p class="join__hint">Approve only if this number matches the one on their phone. Everyone who can watch all of that family's nurseries will be able to watch this one.</p>
        <div class="flex gap-2 w-full">
          <button class="join__approve" :disabled="deciding" @click="decide('approve')">Approve</button>
          <button class="join__reject" :disabled="deciding" @click="decide('reject')">Reject</button>
        </div>
      </div>

      <div v-else-if="view === 'joining'" class="join__card" role="status">
        <p class="font-medium">Joining…</p>
      </div>

      <div v-else-if="view === 'joined' && joined" class="join__card" role="status">
        <p class="join__name">This is now “{{ joined.nursery }}”{{ joined.family ? ` in “${joined.family}”` : '' }}</p>
        <p v-if="camera === 'checking'" class="text-sm text-gray-300">Connecting its camera…</p>
        <p v-else-if="camera === 'live'" class="text-sm text-green-300">Connected. Parents can pick it on their phones now.</p>
        <template v-else>
          <p class="text-sm text-red-300" role="alert">It joined, but it isn't connected yet, so nobody can watch it. Check the Wi-Fi, then turn Monitor off and on above.</p>
          <button class="control-button w-full text-sm" @click="checkCamera">Check again</button>
        </template>
      </div>
    </div>

    <p v-if="error" class="text-sm text-red-300 mt-3" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.join__hint { @apply text-xs text-gray-400 leading-relaxed; }
.join__card { @apply rounded-2xl bg-gray-800/70 border border-gray-700/60 p-4 flex flex-col items-center text-center gap-3; }
.join__card--code { @apply bg-white border-white text-gray-900; }
.join__qr { width: 13rem; height: 13rem; }
.join__name { @apply font-medium break-words max-w-full; }
.join__link { @apply text-sm underline; min-height: 44px; }
.join__approve { @apply flex-1 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg disabled:opacity-60; min-height: 44px; }
.join__reject { @apply bg-red-900/60 hover:bg-red-800/70 text-red-100 text-sm rounded-lg px-4 disabled:opacity-60; min-height: 44px; }
</style>

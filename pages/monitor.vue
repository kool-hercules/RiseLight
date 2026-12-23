<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { BrowserQRCodeReader, type IScannerControls } from '@zxing/browser'
import { randomSecret, parseNurseryClaim, parsePairingPayload } from '../utils/monitorSecurity'
import { getPairingStatus, redeemPairingInvite } from '../utils/monitorApi'
import { createPairingPoll, type PairingPoll } from '../utils/pairingPoll'
import { useMonitorViewer } from '../composables/useMonitorViewer'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { NIGHT_VIEW_CURVES, nightViewFilterId, useNightView } from '../composables/useNightView'
import { LISTEN_BOOST_LABELS, nextListenBoost } from '../utils/listenBoost'
import NurserySwitcher from '../components/monitor/NurserySwitcher.vue'
import NurseryManager from '../components/monitor/NurseryManager.vue'

const viewer = useMonitorViewer()
const family = useMonitorFamily()
const nightView = useNightView()
const nightViewFilters = (['on', 'strong'] as const).map(level => ({ id: nightViewFilterId(level), ...NIGHT_VIEW_CURVES[level] }))
const listenBoostLabel = computed(() => LISTEN_BOOST_LABELS[viewer.listenBoost.value])
const video = ref<HTMLVideoElement | null>(null)
const audio = ref<HTMLAudioElement | null>(null)
const scanVideo = ref<HTMLVideoElement | null>(null)
const scanning = ref(false)
const pairing = ref(false)
const pairingError = ref<string | null>(null)
const inviteText = ref('')
const defaultDeviceName = (): string => {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent
  if (/iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) return 'Parent iPad'
  if (/iPhone/.test(agent)) return 'Parent iPhone'
  if (/Android/.test(agent)) return 'Parent phone'
  if (/Macintosh/.test(agent)) return 'Parent Mac'
  return 'Parent device'
}
const deviceName = ref(defaultDeviceName())
const fingerprint = ref<string | null>(null)
// The nursery approved and the credential is being saved: too late to cancel.
const approving = ref(false)
const showFamily = ref(false)
// Set when this page was opened from an invitation link or QR code.
const linkInvite = ref<string | null>(null)
// Set when it was opened from the code a new nursery device shows.
const linkClaim = ref<string | null>(null)
const confirmingLeave = ref(false)
const leaveError = ref<string | null>(null)
let scannerControls: IScannerControls | null = null
let pairingPoll: PairingPoll | null = null
// Bumped whenever a pairing attempt is abandoned (leave, unmount) so a redeem
// still in flight cannot start polling afterwards.
let pairingAttempt = 0

const cancelPairing = (): void => {
  pairingAttempt += 1
  pairingPoll?.cancel()
  pairingPoll = null
}
let familyPoll: ReturnType<typeof setInterval> | null = null

const CLAIM_NEEDS_OWNER = "That code adds a nursery. Scan it on an owner's or admin's phone: open the baby monitor there, tap •••, then Add a nursery."

const credentialRole = computed(() => viewer.credential.value?.role ?? null)
const statusLabel = computed(() => {
  if (viewer.state.value === 'connected' && !viewer.videoAvailable.value) return 'Connected · waiting for nursery camera'
  return viewer.state.value === 'connected' ? 'Live' : viewer.state.value
})
// iOS plays nursery audio natively; surface its state next to the video's.
const nativeAudioNotice = computed(() => {
  const status = viewer.nativeStatus.value
  if (!viewer.nativeAudio || !status || viewer.state.value === 'error') return null
  const room = viewer.severalNurseries.value ? viewer.nurseryName.value : null
  // Should never last: the sound and the picture are from different rooms.
  if (room && status.nurseryId && status.nurseryId !== viewer.nurseryId.value) return `Audio is from ${status.nurseryName ?? 'another room'}`
  if (status.alerting) return room ? `${room}: audio lost` : 'Nursery audio lost'
  if (viewer.nativeError.value) return 'Audio unavailable'
  if (status.state === 'stopped') return 'Audio stopped'
  if (status.state === 'paused') return 'Audio paused: Background sound is off'
  if (status.state !== 'connected') return 'Audio reconnecting'
  return null
})
// iOS: with notifications off, a drop or a stopped monitor can't reach a
// locked phone. Say so while it can still be fixed. Not once native audio has
// stopped: nothing is listening to warn about, and the setting is only
// re-read while it runs.
const notificationsOffNotice = computed(() =>
  viewer.nativeAudio && viewer.state.value !== 'error' && viewer.nativeStatus.value?.state !== 'stopped' &&
  viewer.nativeStatus.value?.notificationsAllowed === false
    ? "RiseLight's notifications are off, hidden from the Lock Screen, or not Time Sensitive, so this phone can't warn you if the monitor stops. Turn on Allow Notifications, Lock Screen and Time Sensitive Notifications in Settings > Notifications > RiseLight."
    : null
)

const stopScan = (): void => {
  scannerControls?.stop()
  scannerControls = null
  scanning.value = false
}

const submitInvite = async (payload: string): Promise<void> => {
  // A double tap, or the scanner reporting the same QR twice before it stops,
  // must not redeem the invitation twice.
  if (pairing.value) return
  const invite = parsePairingPayload(payload)
  if (!invite) {
    pairingError.value = 'That is not a RiseLight family invitation.'
    return
  }
  stopScan()
  cancelPairing()
  const attempt = pairingAttempt
  pairing.value = true
  pairingError.value = null
  const secret = randomSecret()
  try {
    const response = await redeemPairingInvite(invite, deviceName.value, secret)
    if (attempt !== pairingAttempt) return
    fingerprint.value = response.fingerprint
    pairingPoll = createPairingPoll({
      getStatus: () => getPairingStatus(response.requestId, secret),
      onApproved: async (credential, stillWanted) => {
        approving.value = true
        try {
          await viewer.saveCredential(credential)
        } finally {
          approving.value = false
        }
        // Left the page while the credential was saving: keep it, but don't
        // open a connection nobody is watching.
        if (!stillWanted()) return
        pairing.value = false
        fingerprint.value = null
        await viewer.connect()
      },
      onRejected: () => {
        pairing.value = false
        pairingError.value = 'The family invitation was rejected.'
      },
      onTimeout: () => {
        pairing.value = false
        fingerprint.value = null
        pairingError.value = 'The nursery did not answer in time. Ask for a new invitation and try again.'
      },
      onError: handlePairingError
    })
    pairingPoll.start()
  } catch (cause) {
    if (attempt === pairingAttempt) handlePairingError(cause)
  }
}

// Gives up on the request in progress (a wrong invitation, or a nursery that
// isn't answering) so another invitation can be used. An invitation link is
// single-use and already redeemed, so its Join button goes too.
const startOver = (): void => {
  cancelPairing()
  pairing.value = false
  fingerprint.value = null
  pairingError.value = null
  linkInvite.value = null
}

const handlePairingError = (cause: unknown): void => {
  pairing.value = false
  pairingError.value = cause instanceof Error ? cause.message : 'Pairing failed'
}

const startScan = async (): Promise<void> => {
  pairingError.value = null
  scanning.value = true
  await nextTick()
  if (!scanVideo.value) return
  try {
    const reader = new BrowserQRCodeReader(undefined, { delayBetweenScanAttempts: 250 })
    scannerControls = await reader.decodeFromVideoDevice(undefined, scanVideo.value, result => {
      if (result) void submitInvite(result.getText())
    })
  } catch (cause) {
    handlePairingError(cause)
    stopScan()
  }
}

const leaveFamily = async (): Promise<void> => {
  stopScan()
  cancelPairing()
  leaveError.value = null
  try {
    await viewer.leave()
  } catch {
    // The stored secret could not be removed, so this device is still in the
    // family. Say so where the user asked to leave, for another try.
    leaveError.value = 'Could not leave this family. Try again.'
    return
  }
  family.forget()
  confirmingLeave.value = false
  linkInvite.value = null
  pairingError.value = null
  pairing.value = false
  fingerprint.value = null
  inviteText.value = ''
  showFamily.value = false
}

const toggleFamily = async (): Promise<void> => {
  showFamily.value = !showFamily.value
  if (showFamily.value) await family.refresh()
}

onMounted(async () => {
  const url = new URL(window.location.href)
  const invited = url.searchParams.get('invite')
  if (invited) {
    // Keep the one-time code out of browser history and screenshots of the URL.
    url.searchParams.delete('invite')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
    linkInvite.value = parsePairingPayload(invited)
    if (!linkInvite.value) pairingError.value = 'That invitation link is incomplete. Ask for a new one.'
  }
  // While the owner's invite code is on screen, watch for it being used so a
  // spent code comes down and the approval card shows.
  familyPoll = setInterval(() => {
    if (showFamily.value && family.inviteQr.value && !family.inviteExpired.value) void family.refresh()
  }, 5000)
  const claimed = url.searchParams.get('claim')
  if (claimed) {
    url.searchParams.delete('claim')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  }
  await viewer.loadCredential()
  if (claimed) {
    if (credentialRole.value === 'owner') {
      linkClaim.value = parseNurseryClaim(claimed)
      await toggleFamily()
    } else {
      pairingError.value = CLAIM_NEEDS_OWNER
    }
  }
  if (viewer.credential.value && viewer.credential.value.role !== 'monitor') await viewer.connect()
})
onBeforeUnmount(() => {
  if (familyPoll) clearInterval(familyPoll)
  stopScan()
  cancelPairing()
})
</script>

<template>
  <main class="monitor-page">
    <template v-if="!viewer.credentialReady.value">
      <div class="monitor-card">Loading secure access…</div>
    </template>

    <template v-else-if="credentialRole === 'monitor'">
      <div class="monitor-card text-center">
        <h1 class="text-2xl font-semibold mb-3">This is the nursery device</h1>
        <p class="text-white/70 mb-6">Watch from a different device or browser. On the same computer, use another browser or a private window.</p>
        <NuxtLink to="/" class="control-button inline-block">Back to RiseLight</NuxtLink>
      </div>
    </template>

    <template v-else-if="!viewer.credential.value">
      <div class="monitor-card pairing-card">
        <h1 class="text-2xl font-semibold mb-2">{{ linkInvite ? 'Watch the nursery' : 'Join family monitor' }}</h1>
        <p class="text-sm text-white/65 mb-5">
          {{ linkInvite
            ? 'Name this device, then approve it on the nursery screen.'
            : 'The nursery or family owner must create and approve a one-time invitation.' }}
        </p>

        <label class="block text-sm mb-2" for="device-name">Name this device</label>
        <input id="device-name" v-model="deviceName" maxlength="40" class="monitor-input mb-4" autocomplete="off">

        <button v-if="linkInvite && !pairing" class="control-button w-full" :disabled="pairing" @click="submitInvite(linkInvite)">Join</button>

        <template v-if="!linkInvite">
        <video v-if="scanning" ref="scanVideo" class="scan-preview" muted playsinline aria-label="QR scanner preview" />
        <button v-if="!scanning" class="control-button w-full" @click="startScan">Scan invitation QR</button>
        <button v-else class="control-button w-full mt-3" @click="stopScan">Stop scanning</button>

        <details class="mt-5 text-sm text-white/60">
          <summary>Enter invitation manually</summary>
          <textarea v-model="inviteText" class="monitor-input mt-3 h-20" aria-label="Invitation code" />
          <button class="control-button w-full mt-2" :disabled="pairing" @click="submitInvite(inviteText)">Request access</button>
        </details>
        </template>

        <div v-if="pairing" class="mt-5 rounded-xl bg-white/10 p-4 text-center" role="status">
          <p class="text-sm text-white/70">Confirm this fingerprint on the approving device:</p>
          <p class="font-mono text-3xl tracking-widest mt-2">{{ fingerprint }}</p>
          <button v-if="!approving" class="monitor-round-button mt-4" @click="startOver">Cancel</button>
        </div>
        <p v-if="pairingError" class="text-red-300 text-sm mt-4" role="alert">{{ pairingError }}</p>
      </div>
    </template>

    <template v-else>
      <!-- Night view curves (see useNightView): drop the noise floor, then gamma. -->
      <svg class="night-view-filters" aria-hidden="true" focusable="false">
        <filter v-for="curve in nightViewFilters" :id="curve.id" :key="curve.id" color-interpolation-filters="sRGB">
          <feColorMatrix type="saturate" :values="String(curve.saturation)" />
          <feComponentTransfer>
            <feFuncR type="linear" :slope="curve.slope" :intercept="curve.intercept" />
            <feFuncG type="linear" :slope="curve.slope" :intercept="curve.intercept" />
            <feFuncB type="linear" :slope="curve.slope" :intercept="curve.intercept" />
          </feComponentTransfer>
          <feComponentTransfer>
            <feFuncR type="gamma" amplitude="1" :exponent="curve.exponent" offset="0" />
            <feFuncG type="gamma" amplitude="1" :exponent="curve.exponent" offset="0" />
            <feFuncB type="gamma" amplitude="1" :exponent="curve.exponent" offset="0" />
          </feComponentTransfer>
        </filter>
      </svg>
      <video :ref="element => { video = element as HTMLVideoElement | null; viewer.setVideoElement(video) }" class="monitor-video" :style="{ filter: nightView.filter.value }" autoplay playsinline muted />
      <audio :ref="element => { audio = element as HTMLAudioElement | null; viewer.setAudioElement(audio) }" autoplay />

      <div v-if="!viewer.videoAvailable.value" class="monitor-empty">
        <div class="pulse-ring" />
        <p v-if="viewer.severalNurseries.value" class="mt-5 -mb-4 max-w-full truncate px-6 text-lg font-semibold">{{ viewer.nurseryName.value }}</p>
        <p class="mt-5 capitalize">{{ statusLabel }}</p>
        <p v-if="viewer.error.value" class="text-sm text-red-300 mt-2">{{ viewer.error.value }}</p>
        <button v-if="viewer.error.value === viewer.accessRemovedMessage" class="monitor-round-button monitor-round-button--primary mt-4" @click="leaveFamily">Join a different family</button>
        <p v-if="leaveError && !confirmingLeave" class="text-red-300 text-sm mt-3" role="alert">{{ leaveError }}</p>
      </div>

      <NurserySwitcher
        :credential="viewer.credential.value"
        :current-id="viewer.nurseryId.value"
        :state="viewer.state.value"
        :video-available="viewer.videoAvailable.value"
        :unavailable="viewer.nurseryUnavailable.value"
        @switch="viewer.switchNursery"
      />

      <p v-if="pairingError === CLAIM_NEEDS_OWNER" class="monitor-claim-notice" role="alert">
        {{ pairingError }} <button class="underline" @click="pairingError = null">Dismiss</button>
      </p>

      <p v-if="nativeAudioNotice" class="monitor-audio-notice" :class="{ 'monitor-audio-notice--below-rooms': viewer.severalNurseries.value }" role="status">{{ nativeAudioNotice }}</p>

      <header class="monitor-toolbar monitor-toolbar--top">
        <NuxtLink to="/" class="monitor-icon-button" aria-label="Back to RiseLight">‹</NuxtLink>
        <span class="rounded-full bg-black/55 px-3 py-1.5 text-sm capitalize">{{ statusLabel }}</span>
        <span class="flex items-center gap-2">
          <button class="rounded-full bg-black/55 px-3 py-1.5 text-sm" @click="confirmingLeave = true">Leave this family</button>
          <button v-if="credentialRole === 'owner'" class="monitor-icon-button" aria-label="Family access" @click="toggleFamily">•••</button>
        </span>
      </header>

      <div v-if="confirmingLeave" class="monitor-leave" role="group" aria-label="Leave this family">
        <p class="text-sm">Leave this family? This phone stops watching. The nursery can remove it from its list.</p>
        <div class="flex gap-2 mt-3">
          <button class="monitor-round-button monitor-round-button--primary flex-1" @click="leaveFamily">Leave</button>
          <button class="monitor-round-button flex-1" @click="confirmingLeave = false; leaveError = null">Cancel</button>
        </div>
        <p v-if="leaveError" class="text-red-300 text-sm mt-3" role="alert">{{ leaveError }}</p>
      </div>

      <footer class="monitor-toolbar monitor-toolbar--bottom">
        <p v-if="notificationsOffNotice" class="monitor-hint monitor-hint--warning" role="status">{{ notificationsOffNotice }}</p>
        <p v-if="viewer.nativeAudio" class="monitor-hint">On: keeps playing when you leave the app or lock your phone, alongside other apps. Off: plays only while RiseLight is open.</p>
        <button class="monitor-round-button" :aria-pressed="viewer.muted.value" @click="viewer.setMuted(!viewer.muted.value)">
          {{ viewer.muted.value ? 'Unmute' : 'Mute' }}
        </button>
        <button class="monitor-round-button" @click="viewer.setListenBoost(nextListenBoost(viewer.listenBoost.value))">Volume: {{ listenBoostLabel }}</button>
        <button class="monitor-round-button" :aria-pressed="nightView.enabled.value" @click="nightView.cycle">Night view: {{ nightView.label.value }}</button>
        <button
          v-if="viewer.nativeAudio"
          class="monitor-round-button"
          :aria-pressed="viewer.backgroundSound.value"
          @click="viewer.setBackgroundSound(!viewer.backgroundSound.value)"
        >
          Background sound: {{ viewer.backgroundSound.value ? 'On' : 'Off' }}
        </button>
        <button v-if="viewer.audioBlocked.value || viewer.nativeAudioStopped.value" class="monitor-round-button monitor-round-button--primary" @click="viewer.enableAudio">Listen</button>
        <button class="monitor-round-button" @click="video?.requestFullscreen?.()">Full screen</button>
      </footer>

      <aside v-if="showFamily && credentialRole === 'owner'" class="family-sheet">
        <div class="flex justify-between items-center mb-4">
          <h2 class="text-lg font-semibold">Family access</h2>
          <button @click="showFamily = false">Done</button>
        </div>
        <button class="control-button w-full disabled:opacity-50" :disabled="family.busy.value" @click="family.makeInvite">Invite another device</button>
        <div v-if="family.inviteQr.value && !family.inviteExpired.value" class="my-4 text-center">
          <img :src="family.inviteQr.value" alt="Family invitation QR" class="w-56 h-56 bg-white p-2 mx-auto rounded-xl">
          <p class="text-sm mt-2 tabular-nums" role="timer">Expires in {{ family.inviteCountdown.value }}</p>
        </div>
        <div v-else-if="family.inviteExpired.value" class="my-4 text-center">
          <p class="text-sm" role="status">Code expired</p>
          <button class="control-button w-full mt-2" :disabled="family.busy.value" @click="family.makeInvite">New code</button>
        </div>
        <div v-for="request in family.pending.value" :key="request.id" class="rounded-xl bg-white/10 p-3 mt-3">
          <p>{{ request.displayName }}</p>
          <p class="font-mono text-xl tracking-widest my-2">{{ request.fingerprint }}</p>
          <div class="flex gap-2">
            <button class="control-button flex-1 disabled:opacity-50" :disabled="family.isDeciding(request.id)" @click="family.decide(request.id, 'approve')">Approve</button>
            <button class="px-3 text-red-300 disabled:opacity-50" :disabled="family.isDeciding(request.id)" @click="family.decide(request.id, 'reject')">Reject</button>
          </div>
        </div>
        <div v-for="device in family.devices.value" :key="device.id" class="flex items-center gap-3 border-b border-white/10 py-3">
          <span class="w-2 h-2 rounded-full" :class="device.online ? 'bg-green-400' : 'bg-gray-600'" />
          <span class="flex-1">{{ device.displayName }}</span>
          <button
            v-if="!device.current && !device.revokedAt && device.canRevoke !== false"
            class="text-red-300 text-sm disabled:opacity-50"
            :disabled="family.busy.value"
            @click="family.revoke(device.id)"
          >
            Revoke
          </button>
        </div>
        <p v-if="family.error.value" class="text-red-300 text-sm mt-3" role="alert">{{ family.error.value }}</p>
        <NurseryManager :credential="viewer.credential.value" :claim="linkClaim" />
      </aside>
    </template>
  </main>
</template>

<style scoped>
.monitor-page { @apply fixed inset-0 bg-[#05070d] text-white overflow-hidden flex items-center justify-center; }
.monitor-card { @apply w-full max-w-md mx-5 rounded-2xl bg-white/10 p-6 shadow-2xl; }
.monitor-input { @apply w-full rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-white outline-none focus:border-blue-400; }
.scan-preview { @apply w-full rounded-xl bg-black aspect-square object-cover; }
.night-view-filters { position: absolute; width: 0; height: 0; overflow: hidden; }
.monitor-video { @apply absolute inset-0 w-full h-full object-contain bg-black; }
.monitor-empty { @apply absolute inset-0 flex flex-col items-center justify-center text-white/75; }
.pulse-ring { @apply w-16 h-16 rounded-full border-4 border-blue-400/50; animation: monitor-pulse 1.8s ease-in-out infinite; }
.monitor-toolbar { @apply absolute left-0 right-0 z-10 flex items-center justify-between px-4; }
.monitor-toolbar--top { top: max(1rem, env(safe-area-inset-top)); }
.monitor-toolbar--bottom { bottom: max(1rem, env(safe-area-inset-bottom)); @apply flex-wrap justify-center gap-3; }
.monitor-hint { @apply order-first basis-full max-w-sm mx-auto rounded-xl bg-black/45 px-3 py-1.5 text-center text-xs text-white/80; }
.monitor-hint--warning { @apply bg-amber-600/85 text-white; }
.monitor-audio-notice { @apply absolute z-10 left-1/2 -translate-x-1/2 rounded-full bg-red-600/85 px-4 py-1.5 text-sm; top: calc(max(1rem, env(safe-area-inset-top)) + 3.5rem); }
.monitor-audio-notice--below-rooms { top: calc(max(1rem, env(safe-area-inset-top)) + 7.25rem); }
.monitor-claim-notice { @apply absolute z-20 left-4 right-4 mx-auto max-w-sm rounded-2xl bg-[#111827] p-4 text-sm shadow-2xl; top: calc(max(1rem, env(safe-area-inset-top)) + 7.25rem); }
.monitor-icon-button { @apply w-11 h-11 rounded-full bg-black/55 flex items-center justify-center text-xl; }
.monitor-round-button { @apply min-w-[5.5rem] h-12 rounded-full bg-black/65 px-4 text-sm; }
.monitor-round-button--primary { @apply bg-blue-600; }
.monitor-round-button[aria-pressed='true'] { @apply bg-white/25; }
.monitor-leave { @apply absolute z-20 left-4 right-4 mx-auto max-w-sm rounded-2xl bg-[#111827] p-4 shadow-2xl; top: calc(max(1rem, env(safe-area-inset-top)) + 3.5rem); }
.family-sheet { @apply absolute z-20 right-0 top-0 bottom-0 w-full max-w-sm bg-[#111827] p-5 overflow-y-auto shadow-2xl; padding-top: max(1.25rem, env(safe-area-inset-top)); }
@keyframes monitor-pulse { 0%, 100% { transform: scale(.85); opacity: .45; } 50% { transform: scale(1.1); opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .pulse-ring { animation: none; } }
</style>

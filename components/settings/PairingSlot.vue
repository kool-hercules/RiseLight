<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import type { PairingRequest } from '../../types/monitor'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import { stillWaits, waitText } from '../../utils/newDevice'
import { useNurseryIdentity } from '../../composables/useNurseryIdentity'
import { DECISION_CONFIRMATION_MS, isInPersonRequest, pairingSlotView } from '../../utils/pairingSlot'

// One fixed-size box for the whole pairing exchange on the nursery device:
// Invite family, the QR code and its countdown, the approval card, a short
// confirmation, and the expired state, with a line kept free for errors.
// Nothing here grows or shrinks, so a parent scanning the code (noticed by a
// background poll) or a tap on Approve can't push the rest of settings around.

const family = useMonitorFamily()
const nursery = computed(() => useNurseryIdentity().name.value ?? 'this nursery')

const creating = ref(false)
const deciding = ref<string | null>(null)
const decided = ref<{ name: string; action: 'approve' | 'reject' } | null>(null)
const localError = ref<string | null>(null)
const copied = ref(false)
let decidedTimer: ReturnType<typeof setTimeout> | null = null
let copiedTimer: ReturnType<typeof setTimeout> | null = null

const pending = computed(() => family.pending.value.filter(isInPersonRequest))
const request = computed<PairingRequest | null>(() => pending.value[0] ?? null)
const view = computed(() => pairingSlotView({
  justDecided: decided.value !== null,
  pendingCount: pending.value.length,
  qrLive: Boolean(family.inviteQr.value && !family.inviteExpired.value),
  inviteExpired: family.inviteExpired.value,
  creating: creating.value
}))
const errorText = computed(() => localError.value ?? family.error.value)

const makeInvite = async (): Promise<void> => {
  if (creating.value) return
  creating.value = true
  localError.value = null
  try {
    await family.makeInvite()
  } finally {
    creating.value = false
  }
}

// For a parent device that can't scan, such as a laptop: open the link in
// that device's browser. It is the same one-time, five-minute invitation.
const copyInvite = async (): Promise<void> => {
  const link = family.invite.value?.qrPayload
  if (!link) return
  try {
    await navigator.clipboard.writeText(link)
  } catch {
    localError.value = 'Could not copy the link. Scan the code instead.'
    return
  }
  copied.value = true
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => { copied.value = false }, 3000)
}

const decide = async (target: PairingRequest, action: 'approve' | 'reject'): Promise<void> => {
  if (deciding.value) return
  deciding.value = target.id
  localError.value = null
  try {
    await family.decide(target.id, action)
  } catch (cause) {
    localError.value = cause instanceof Error
      ? cause.message
      : action === 'approve' ? 'Could not approve this device' : 'Could not turn this device down'
    return
  } finally {
    deciding.value = null
  }
  // A request that is still waiting after the call means it didn't go
  // through (the family error says why), so there is nothing to confirm.
  if (family.pending.value.some(item => item.id === target.id)) return
  decided.value = { name: target.displayName, action }
  if (decidedTimer) clearTimeout(decidedTimer)
  decidedTimer = setTimeout(() => { decided.value = null }, DECISION_CONFIRMATION_MS)
}

onBeforeUnmount(() => {
  if (decidedTimer) clearTimeout(decidedTimer)
  if (copiedTimer) clearTimeout(copiedTimer)
})
</script>

<template>
  <section class="pairing-slot" :data-view="view" aria-label="Invite family" data-testid="pairing-slot">
    <div class="pairing-slot__body" aria-live="polite">
      <div v-if="view === 'idle'" class="pairing-slot__stack">
        <svg class="pairing-slot__glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="7" y="2.5" width="10" height="19" rx="2.5" /><path d="M11 18.5h2" />
        </svg>
        <p class="pairing-slot__title">Add a parent's phone</p>
        <p class="pairing-slot__hint">Shows a one-time code to scan. It works once, for five minutes, and you approve the phone here.</p>
        <button class="control-button pairing-slot__primary" @click="makeInvite">Invite family</button>
      </div>

      <div v-else-if="view === 'creating'" class="pairing-slot__stack" role="status">
        <span class="pairing-slot__spinner" aria-hidden="true" />
        <p class="pairing-slot__hint">Making a code…</p>
      </div>

      <div v-else-if="view === 'qr'" class="pairing-slot__qr">
        <img :src="family.inviteQr.value ?? ''" alt="One-time family pairing QR code" class="pairing-slot__qr-image">
        <div class="pairing-slot__qr-text">
          <p class="pairing-slot__name font-semibold text-gray-900">This is {{ nursery }}</p>
          <p class="pairing-slot__hint pairing-slot__hint--dark">Scan with the parent phone's camera, then open the link.</p>
          <p class="pairing-slot__countdown" role="timer">Expires in {{ family.inviteCountdown.value }}</p>
          <button class="pairing-slot__link" @click="copyInvite">
            {{ copied ? 'Link copied' : 'Can\'t scan? Copy the invite link' }}
          </button>
        </div>
      </div>

      <div v-else-if="view === 'expired'" class="pairing-slot__stack">
        <p class="pairing-slot__title" role="status">Code expired</p>
        <p class="pairing-slot__hint">Codes last five minutes. Make a new one when the parent is ready to scan.</p>
        <button class="control-button pairing-slot__primary" :disabled="family.busy.value" @click="makeInvite">New code</button>
      </div>

      <div v-else-if="view === 'request' && request" class="pairing-slot__stack" data-testid="pairing-request">
        <p class="pairing-slot__eyebrow">
          {{ pending.length > 1 ? `1 of ${pending.length} waiting` : 'Waiting for approval' }}
        </p>
        <p class="pairing-slot__title pairing-slot__name">{{ request.displayName }} wants to watch {{ nursery }}</p>
        <p class="pairing-slot__fingerprint">{{ request.fingerprint }}</p>
        <p class="pairing-slot__hint" :data-testid="stillWaits(request.approvableFrom) ? 'device-waits' : undefined">{{ stillWaits(request.approvableFrom) ? waitText(request.approvableFrom) : 'Approve only if this code matches the one on their screen.' }}</p>
        <div class="pairing-slot__actions">
          <button v-if="!stillWaits(request.approvableFrom)" class="control-button pairing-slot__approve" :disabled="deciding !== null || family.isDeciding(request.id)" @click="decide(request, 'approve')">Approve</button>
          <button class="control-button pairing-slot__reject" :disabled="deciding !== null || family.isDeciding(request.id)" @click="decide(request, 'reject')">Reject</button>
        </div>
      </div>

      <div v-else-if="view === 'done' && decided" class="pairing-slot__stack" role="status">
        <svg class="pairing-slot__glyph" :class="decided.action === 'approve' ? 'pairing-slot__glyph--ok' : 'pairing-slot__glyph--muted'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path v-if="decided.action === 'approve'" d="M5 12.5l4.5 4.5L19 7.5" />
          <path v-else d="M7 7l10 10M17 7L7 17" />
        </svg>
        <p class="pairing-slot__title pairing-slot__name">
          {{ decided.action === 'approve' ? `${decided.name} can now watch ${nursery}` : `${decided.name} was turned down` }}
        </p>
      </div>
    </div>

    <p class="pairing-slot__error" :role="errorText ? 'alert' : undefined">{{ errorText ?? '' }}</p>
  </section>
</template>

<style scoped>
/* The box keeps one size for every view. The QR view is the tallest; the
   others centre inside the same space, which holds a name of two lines. min-height (not height) so very large
   text sizes can still grow it rather than clip. */
.pairing-slot {
  @apply rounded-2xl bg-gray-800/70 border border-gray-700/60;
  display: grid;
  grid-template-rows: 1fr auto;
  min-height: 25rem;
  padding: 1rem 1rem 0.25rem;
}

.pairing-slot[data-view='qr'] {
  @apply bg-white border-white text-gray-900;
}

.pairing-slot__body {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
}

.pairing-slot__stack {
  @apply flex flex-col items-center text-center gap-2 w-full;
  max-width: 22rem;
}

.pairing-slot__glyph {
  @apply w-10 h-10 text-blue-300;
}

.pairing-slot__glyph--ok {
  @apply text-green-400;
}

.pairing-slot__glyph--muted {
  @apply text-gray-400;
}

.pairing-slot__title {
  @apply text-base font-medium text-white;
}

.pairing-slot__name {
  @apply w-full break-words;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.pairing-slot__eyebrow {
  @apply text-xs uppercase tracking-wide text-gray-400;
}

.pairing-slot__hint {
  @apply text-xs text-gray-400 leading-relaxed;
}

.pairing-slot__hint--dark {
  @apply text-gray-700;
}

.pairing-slot__primary {
  @apply mt-2 w-full text-sm;
}

.pairing-slot__primary:disabled,
.pairing-slot__approve:disabled,
.pairing-slot__reject:disabled {
  @apply opacity-60;
}

.pairing-slot__spinner {
  @apply w-8 h-8 rounded-full border-2 border-gray-600 border-t-blue-400;
  animation: pairing-spin 0.9s linear infinite;
}

.pairing-slot__qr {
  @apply flex flex-col items-center text-center gap-2;
}

.pairing-slot__qr-image {
  width: 11rem;
  height: 11rem;
}

.pairing-slot__qr-text {
  @apply flex flex-col items-center gap-1;
}

.pairing-slot__countdown {
  @apply text-sm font-medium tabular-nums;
}

.pairing-slot__link {
  @apply text-xs underline;
  min-height: 44px;
  /* Reaches past its line, so the box needn't grow for it. */
  margin-block: -6px;
}

.pairing-slot__fingerprint {
  @apply font-mono text-3xl tracking-widest text-white tabular-nums;
}

.pairing-slot__actions {
  @apply flex gap-2 w-full mt-1;
}

.pairing-slot__approve {
  @apply flex-1 bg-blue-600 hover:bg-blue-500 text-sm;
  min-height: 44px;
}

.pairing-slot__reject {
  @apply bg-red-900/60 hover:bg-red-800/70 text-red-100 text-sm px-4;
  min-height: 44px;
}

/* Always there, empty or not, so an error appearing never moves anything. */
.pairing-slot__error {
  @apply text-xs text-red-300 text-center;
  min-height: 2.25rem;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  padding-top: 0.25rem;
}

.pairing-slot[data-view='qr'] .pairing-slot__error {
  @apply text-red-700;
}

@keyframes pairing-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .pairing-slot__spinner { animation: none; }
}
</style>

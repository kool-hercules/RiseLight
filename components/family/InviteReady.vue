<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { CreatedFamilyInvite } from '../../types/monitor'
import { describeMoment } from '../../utils/inviteChoices'

// The one time the link and code can be seen: the server keeps only hashes.

const props = defineProps<{ invite: CreatedFamilyInvite }>()
const emit = defineEmits<{ done: [] }>()

const forPhone = props.invite.kind === 'device'
const canShare = ref(false)
const copied = ref(false)
const problem = ref<string | null>(null)
const qr = ref<string | null>(null)
const showQr = ref(forPhone)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

const typeAt = `${new URL(props.invite.link).host}/join`
const expires = describeMoment(props.invite.expiresAt, new Date())

onMounted(async () => {
  void import('qrcode')
    .then(({ default: QRCode }) => QRCode.toDataURL(props.invite.link, { width: 320, margin: 2 }))
    .then(image => { qr.value = image })
    .catch(() => undefined)
  try {
    const { Share } = await import('@capacitor/share')
    canShare.value = (await Share.canShare()).value
  } catch {
    // Copying still works.
  }
})
onBeforeUnmount(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
})

const share = async (): Promise<void> => {
  problem.value = null
  const { Share } = await import('@capacitor/share')
  try {
    await Share.share({
      title: 'RiseLight invitation',
      text: `Join our family on RiseLight. Open this link on your phone, type your name, and I’ll approve you. It works once, until ${expires}.`,
      url: props.invite.link
    })
  } catch (cause) {
    // Closing the share sheet rejects too ("AbortError", "Share canceled").
    const reason = cause instanceof Error ? `${cause.name} ${cause.message}` : ''
    if (!/abort|cancel/i.test(reason)) problem.value = 'Couldn’t open sharing. Copy the link instead.'
  }
}

const copy = async (): Promise<void> => {
  problem.value = null
  try {
    await navigator.clipboard.writeText(props.invite.link)
  } catch {
    problem.value = 'Couldn’t copy the link. Share it, or read out the code.'
    return
  }
  copied.value = true
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => { copied.value = false }, 3000)
}
</script>

<template>
  <section class="invite-ready" aria-label="Invitation ready" data-testid="invite-ready">
    <p class="text-base font-medium text-white">{{ forPhone ? 'Scan this with your other phone' : 'Send this invitation' }}</p>
    <p class="text-xs text-gray-400 mt-1">Works once, until {{ expires }}. You approve {{ forPhone ? 'the phone' : 'them' }} here before anything is shared.</p>

    <div v-if="showQr && qr" class="text-center my-4">
      <img :src="qr" alt="Invitation QR code" class="w-44 h-44 mx-auto rounded-xl bg-white p-1">
    </div>

    <div class="flex gap-2 mt-4">
      <button v-if="canShare" class="invite-ready__primary" @click="share">Share link</button>
      <button :class="canShare ? 'control-button text-sm' : 'invite-ready__primary'" @click="copy">{{ copied ? 'Copied' : 'Copy link' }}</button>
    </div>
    <p v-if="problem" class="text-sm text-red-300 mt-2" role="alert">{{ problem }}</p>

    <p class="text-xs text-gray-400 mt-4">Or read them this code to type at {{ typeAt }}</p>
    <p class="invite-ready__code">{{ invite.code }}</p>

    <div class="flex justify-between mt-3">
      <button v-if="!forPhone" class="invite-ready__link" @click="showQr = !showQr">{{ showQr ? 'Hide QR code' : 'Show QR code' }}</button>
      <button class="invite-ready__link ml-auto" @click="emit('done')">Done</button>
    </div>
    <p class="text-xs text-gray-500">The link and code are shown only now. Lost it? Cancel it below and make another.</p>
  </section>
</template>

<style scoped>
.invite-ready { @apply rounded-2xl bg-gray-800/70 border border-gray-700/60 p-4; }
.invite-ready__primary { @apply flex-1 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-colors; min-height: 44px; }
.invite-ready__code { @apply font-mono text-xl tracking-wider text-white mt-1; user-select: text; -webkit-user-select: text; }
.invite-ready__link { @apply text-sm text-blue-300; min-height: 44px; }
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import type { PairingRequest } from '../../types/monitor'
import { useCodeEntry } from '../../composables/useCodeEntry'
import { isInPersonRequest } from '../../utils/pairingSlot'
import { stillWaits, waitText } from '../../utils/newDevice'
import { describeMoment, ROLE_LABEL } from '../../utils/inviteChoices'

// Someone asking to join, with everything needed to tell the right person from
// a stranger holding a forwarded link: what they typed, what the inviter called
// them, and what they would get. Someone joining from afar reads out the six
// digits on their screen and the approver types them; this device is never told
// what they should be. With the nursery's in-person code the two are compared.

const props = defineProps<{ request: PairingRequest; busy: boolean; /** Answered or expired while its code was being typed. */ gone?: boolean }>()
const emit = defineEmits<{ decide: [action: 'approve' | 'reject', code?: string] }>()

const isPhone = computed(() => props.request.purpose === 'device')
const role = computed(() => props.request.role ? ROLE_LABEL[props.request.role] : null)
const canDecide = computed(() => props.request.canDecide !== false)

const grants = computed(() => {
  if (isPhone.value) return props.request.memberName ? `Another phone for ${props.request.memberName}` : 'Another phone for someone already in your family'
  const parts = [role.value ? `Joins as ${role.value.toLowerCase()}` : 'Asked with the nursery’s code']
  if (props.request.accessExpiresAt) parts.push(`until ${describeMoment(props.request.accessExpiresAt, new Date())}`)
  const rooms = props.request.nurseryNames
  if (rooms) parts.push(rooms.length ? `sees ${rooms.join(', ')}` : 'but the nursery they were invited to was removed')
  return parts.join(', ')
})
const origin = computed(() => {
  const { label, invitedBy } = props.request
  if (isPhone.value || !invitedBy) return null
  return label ? `${invitedBy} invited “${label}”` : `Invited by ${invitedBy}`
})

const needsCode = computed(() => !isInPersonRequest(props.request))
const inputId = computed(() => `join-code-${props.request.id}`)
const entry = useCodeEntry()
const error = computed(() => entry.errorOf(props.request.id))
const digits = ref('')
let blurTimer: ReturnType<typeof setTimeout> | undefined

const typed = (event: Event): void => {
  const input = event.target as HTMLInputElement
  digits.value = input.value.replace(/\D/g, '').slice(0, 6)
  input.value = digits.value
  entry.clearError(props.request.id)
}
const focused = (): void => {
  clearTimeout(blurTimer)
  entry.hold(props.request.id)
}
// Not at once: the field also loses focus to the button being pressed.
const blurred = (): void => {
  clearTimeout(blurTimer)
  blurTimer = setTimeout(() => { if (!digits.value) entry.release(props.request.id) }, 600)
}
const approve = (): void => {
  if (props.busy || props.gone) return
  if (!needsCode.value) emit('decide', 'approve')
  else if (digits.value.length === 6) emit('decide', 'approve', digits.value)
}
onBeforeUnmount(() => {
  clearTimeout(blurTimer)
  entry.release(props.request.id)
})
</script>

<template>
  <article class="join-request" :aria-label="`${request.displayName} is waiting for approval`" data-testid="join-request">
    <p class="join-request__name">{{ request.displayName }} wants to {{ isPhone ? 'be added' : 'join' }}</p>
    <p class="join-request__detail">{{ grants }}</p>
    <p v-if="origin" class="join-request__detail">{{ origin }}</p>
    <p v-if="!needsCode" class="join-request__code">{{ request.fingerprint }}</p>
    <template v-if="canDecide && stillWaits(request.approvableFrom)">
      <p class="join-request__label" data-testid="device-waits">{{ waitText(request.approvableFrom) }}</p>
      <div class="join-request__actions">
        <button type="button" class="join-request__reject" :disabled="busy || gone" @click="emit('decide', 'reject')">Turn down</button>
      </div>
    </template>
    <form v-else-if="canDecide" @submit.prevent="approve">
      <template v-if="needsCode">
        <label class="join-request__label" :for="inputId">
          {{ isPhone ? 'Type the code shown on the new phone' : 'Call them and type the code they read out' }}
        </label>
        <input
          :id="inputId"
          class="join-request__input"
          :value="digits"
          inputmode="numeric"
          autocomplete="off"
          placeholder="000000"
          :readonly="busy || gone"
          :aria-invalid="error !== null"
          :aria-describedby="`${inputId}-note`"
          @input="typed"
          @focus="focused"
          @blur="blurred"
        >
        <!-- Two lines are kept free, so a message doesn't move the buttons. -->
        <p :id="`${inputId}-note`" class="join-request__note" :class="{ 'join-request__note--error': error || gone }" role="status">
          {{ error ?? (gone ? 'This request is no longer waiting. Someone else answered it, or it ran out.' : 'Don’t approve anyone who can’t tell you their code.') }}
        </p>
      </template>
      <p v-else class="join-request__hint">Approve only if this code is on their screen.</p>
      <div class="join-request__actions">
        <button type="submit" class="join-request__approve" :disabled="busy || gone || (needsCode && digits.length !== 6)">Approve</button>
        <button v-if="gone" type="button" class="join-request__reject" @click="entry.release(request.id)">Close</button>
        <button v-else type="button" class="join-request__reject" :disabled="busy" @click="emit('decide', 'reject')">Turn down</button>
      </div>
    </form>
    <p v-else class="join-request__hint">Only the owner can approve this.</p>
  </article>
</template>

<style scoped>
.join-request { @apply rounded-2xl bg-blue-950/60 border border-blue-400/30 p-4; }
.join-request__name { @apply text-base font-medium text-white; overflow-wrap: anywhere; }
.join-request__detail { @apply text-sm text-gray-300 mt-0.5; overflow-wrap: anywhere; }
.join-request__code { @apply font-mono text-2xl tracking-widest tabular-nums text-white mt-3; }
.join-request__label { @apply block text-sm text-gray-200 mt-3 mb-1; }
/* 16px or more, or iOS zooms the page in on focus. */
.join-request__input { @apply w-full rounded-lg border border-white/20 bg-black/30 px-3 font-mono text-2xl tracking-widest tabular-nums text-white outline-none focus:border-blue-400; min-height: 48px; }
.join-request__input::placeholder { @apply text-gray-600; }
.join-request__note { @apply text-xs leading-4 text-gray-400 mt-1; min-height: 2rem; }
.join-request__note--error { @apply text-red-300; }
.join-request__hint { @apply text-xs text-gray-400 mt-1; }
.join-request__actions { @apply flex gap-2 mt-3; }
.join-request__approve { @apply flex-1 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-colors; min-height: 44px; }
.join-request__reject { @apply bg-gray-800 hover:bg-gray-700 text-red-200 text-sm rounded-lg px-4 transition-colors; min-height: 44px; }
.join-request__approve:disabled, .join-request__reject:disabled { @apply opacity-60; }
</style>

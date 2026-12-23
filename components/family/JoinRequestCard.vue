<script setup lang="ts">
import { computed } from 'vue'
import type { PairingRequest } from '../../types/monitor'
import { describeMoment, ROLE_LABEL } from '../../utils/inviteChoices'

// Someone asking to join, with everything needed to tell the right person from
// a stranger holding a forwarded link: what they typed, what the inviter called
// them, what they would get, and the code on their screen.

const props = defineProps<{ request: PairingRequest; busy: boolean }>()
const emit = defineEmits<{ decide: [action: 'approve' | 'reject'] }>()

const isPhone = computed(() => props.request.purpose === 'device')
const role = computed(() => props.request.role ? ROLE_LABEL[props.request.role] : null)
const canDecide = computed(() => props.request.canDecide !== false)

const grants = computed(() => {
  if (isPhone.value) return props.request.memberName ? `Another phone for ${props.request.memberName}` : 'Another phone for someone already in your family'
  const parts = [role.value ? `Joins as ${role.value.toLowerCase()}` : 'Asked with the nursery’s code']
  if (props.request.accessExpiresAt) parts.push(`until ${describeMoment(props.request.accessExpiresAt, new Date())}`)
  if (props.request.nurseryNames?.length) parts.push(`sees ${props.request.nurseryNames.join(', ')}`)
  return parts.join(', ')
})
const origin = computed(() => {
  const { label, invitedBy } = props.request
  if (isPhone.value || !invitedBy) return null
  return label ? `${invitedBy} invited “${label}”` : `Invited by ${invitedBy}`
})
</script>

<template>
  <article class="join-request" :aria-label="`${request.displayName} is waiting for approval`" data-testid="join-request">
    <p class="join-request__name">{{ request.displayName }} wants to {{ isPhone ? 'be added' : 'join' }}</p>
    <p class="join-request__detail">{{ grants }}</p>
    <p v-if="origin" class="join-request__detail">{{ origin }}</p>
    <p class="join-request__code">{{ request.fingerprint }}</p>
    <template v-if="canDecide">
      <p class="join-request__hint">
        {{ isPhone ? 'Approve only if this code is on the new phone.' : 'Call or text them and ask for their code. Approve only if it matches.' }}
      </p>
      <div class="join-request__actions">
        <button class="join-request__approve" :disabled="busy" @click="emit('decide', 'approve')">Approve</button>
        <button class="join-request__reject" :disabled="busy" @click="emit('decide', 'reject')">Turn down</button>
      </div>
    </template>
    <p v-else class="join-request__hint">Only the owner can approve this.</p>
  </article>
</template>

<style scoped>
.join-request { @apply rounded-2xl bg-blue-950/60 border border-blue-400/30 p-4; }
.join-request__name { @apply text-base font-medium text-white; overflow-wrap: anywhere; }
.join-request__detail { @apply text-sm text-gray-300 mt-0.5; overflow-wrap: anywhere; }
.join-request__code { @apply font-mono text-2xl tracking-widest tabular-nums text-white mt-3; }
.join-request__hint { @apply text-xs text-gray-400 mt-1; }
.join-request__actions { @apply flex gap-2 mt-3; }
.join-request__approve { @apply flex-1 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-colors; min-height: 44px; }
.join-request__reject { @apply bg-gray-800 hover:bg-gray-700 text-red-200 text-sm rounded-lg px-4 transition-colors; min-height: 44px; }
.join-request__approve:disabled, .join-request__reject:disabled { @apply opacity-60; }
</style>

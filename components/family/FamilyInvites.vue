<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CreateFamilyInvite, FamilyInvite } from '../../types/monitor'
import { useCodeEntry, useSteady } from '../../composables/useCodeEntry'
import { useFamilyInvites, useFamilyInvitesPolling } from '../../composables/useFamilyInvites'
import { describeMoment, ROLE_LABEL } from '../../utils/inviteChoices'
import InviteForm from './InviteForm.vue'
import InviteReady from './InviteReady.vue'
import JoinRequestCard from './JoinRequestCard.vue'

// Everything about inviting from a parent's phone: who is waiting, a new
// invitation, and the ones already sent. The server says what this person may
// do; this only hides what it would refuse. Used by the monitor's family sheet
// and by settings.

const emit = defineEmits<{ changed: [] }>()

const invites = useFamilyInvites()
useFamilyInvitesPolling({ open: true })

const composing = ref(false)
const confirming = ref<string | null>(null)

const data = computed(() => invites.data.value)
const { shown: requests } = useSteady(() => data.value?.pending ?? [])
const isWaiting = (id: string): boolean => data.value?.pending.some(request => request.id === id) ?? false
const canInvite = computed(() => (data.value?.invitableRoles.length ?? 0) > 0)

const send = async (invite: CreateFamilyInvite): Promise<void> => {
  if (await invites.create(invite)) composing.value = false
}
const entry = useCodeEntry()
const decide = async (id: string, action: 'approve' | 'reject', code?: string): Promise<void> => {
  if (!await invites.decide(id, action, code)) return
  entry.release(id)
  emit('changed')
}
const cancel = async (id: string): Promise<void> => {
  confirming.value = null
  await invites.cancel(id)
}

const nameOf = (invite: FamilyInvite): string => {
  if (invite.kind === 'device') return 'Another phone of yours'
  return invite.label ?? (invite.role ? ROLE_LABEL[invite.role] : 'Invitation')
}
const statusOf = (invite: FamilyInvite): string => {
  const role = invite.kind === 'member' && invite.label && invite.role ? `${ROLE_LABEL[invite.role]}. ` : ''
  switch (invite.status) {
    case 'active': return `${role}Not used yet, works until ${describeMoment(invite.expiresAt, new Date())}`
    case 'requested': return `${role}Waiting for approval`
    case 'joined': return `${role}Joined`
    case 'declined': return `${role}Turned down`
    case 'cancelled': return `${role}Cancelled`
    case 'expired': return `${role}Expired`
  }
}
</script>

<template>
  <div class="family-invites" aria-live="polite">
    <p v-if="!data && !invites.error.value" class="text-sm text-gray-400" role="status">Loading your family…</p>

    <template v-if="data">
      <JoinRequestCard
        v-for="request in requests"
        :key="request.id"
        :request="request"
        :busy="invites.isWorking(request.id)"
        :gone="!isWaiting(request.id)"
        class="mb-3"
        @decide="(action, code) => decide(request.id, action, code)"
      />

      <InviteReady v-if="invites.created.value" :key="invites.created.value.id" :invite="invites.created.value" @done="invites.dismissCreated" />
      <InviteForm
        v-else-if="composing"
        :roles="data.invitableRoles"
        :nurseries="data.nurseries"
        :busy="invites.creating.value"
        @submit="send"
        @cancel="composing = false"
      />
      <template v-else>
        <button v-if="canInvite" class="family-invites__primary" @click="composing = true">Invite someone</button>
        <button
          v-if="data.canAddOwnDevice"
          class="control-button w-full text-sm mt-2"
          :disabled="invites.creating.value"
          @click="send({ kind: 'device' })"
        >
          Add another phone of mine
        </button>
        <p v-if="!canInvite" class="text-xs text-gray-400 mt-2">
          {{ data.role === 'sitter' && data.accessExpiresAt
            ? `You can watch until ${describeMoment(data.accessExpiresAt, new Date())}.`
            : 'To invite someone else, ask the family’s owner or an admin.' }}
        </p>
      </template>
    </template>

    <p v-if="invites.error.value" class="text-sm text-red-300 mt-3" role="alert">{{ invites.error.value }}</p>

    <template v-if="data && data.invites.length">
      <h3 class="family-invites__heading">Invitations</h3>
      <ul aria-label="Invitations">
        <li v-for="invite in data.invites" :key="invite.id" class="family-invites__row">
          <span class="min-w-0 flex-1">
            <span class="block text-sm text-white truncate">{{ nameOf(invite) }}</span>
            <span class="block text-xs text-gray-400">{{ statusOf(invite) }}</span>
          </span>
          <template v-if="invite.canCancel">
            <template v-if="confirming === invite.id">
              <button class="family-invites__cancel" @click="cancel(invite.id)">Yes, cancel it</button>
              <button class="family-invites__keep" @click="confirming = null">Keep</button>
            </template>
            <button
              v-else
              class="family-invites__cancel"
              :aria-label="`Cancel invitation: ${nameOf(invite)}`"
              :disabled="invites.isWorking(invite.id)"
              @click="confirming = invite.id"
            >
              Cancel
            </button>
          </template>
        </li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.family-invites__primary { @apply w-full bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-colors; min-height: 48px; }
.family-invites__heading { @apply text-sm font-medium text-white mt-6 mb-1; }
.family-invites__row { @apply flex items-center gap-2 border-b border-white/10 py-2; min-height: 52px; }
.family-invites__cancel { @apply text-sm text-red-300 px-2 disabled:opacity-50; min-height: 44px; }
.family-invites__keep { @apply text-sm text-gray-200 px-2; min-height: 44px; }
</style>

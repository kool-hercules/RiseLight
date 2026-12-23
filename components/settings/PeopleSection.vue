<script setup lang="ts">
import { computed } from 'vue'
import type { FamilyDevice } from '../../types/monitor'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import { isInPersonRequest } from '../../utils/pairingSlot'
import { describeMoment, ROLE_LABEL } from '../../utils/inviteChoices'
import FamilyInvites from '../family/FamilyInvites.vue'
import JoinRequestCard from '../family/JoinRequestCard.vue'
import PairingSlot from './PairingSlot.vue'

// Who can watch this nursery. The pairing slot comes first and never changes
// size; the list sits under it and is the last thing in the section, and the
// server returns it oldest first, so a newly approved phone is added at the
// end and nothing above it moves. People invited from a parent's phone wait
// below the list for the same reason.
//
// On a parent's phone there is no pairing slot: it invites people remotely.

defineProps<{ enabled: boolean }>()
const emit = defineEmits<{ 'open-section': [id: 'nurseries'] }>()

const family = useMonitorFamily()

const isParentDevice = computed(() => {
  const role = family.credential.value?.role
  return role === 'owner' || role === 'viewer'
})

const roleLabel = (device: FamilyDevice): string => {
  if (device.role === 'monitor') return 'This nursery'
  const role = device.accessRole ? ROLE_LABEL[device.accessRole] : device.role === 'owner' ? 'Owner' : 'Can watch'
  return device.accessExpiresAt ? `${role} until ${describeMoment(device.accessExpiresAt, new Date())}` : role
}

const devices = computed(() => family.devices.value.filter(device => !device.revokedAt))
const remoteRequests = computed(() => family.pending.value.filter(request => !isInPersonRequest(request)))
</script>

<template>
  <div class="settings-section">
    <template v-if="family.credential.value && (enabled || isParentDevice)">
      <FamilyInvites v-if="isParentDevice" @changed="family.refresh" />
      <PairingSlot v-else />

      <h3 v-if="!isParentDevice || devices.length" class="settings-section__heading mt-6">Who has access</h3>
      <p v-if="devices.length === 0 && !isParentDevice" class="text-xs text-gray-500">No parent phones yet.</p>
      <ul v-else class="space-y-2" aria-label="Who has access">
        <li v-for="device in devices" :key="device.id" class="flex items-center gap-3 rounded-lg bg-gray-800/70 p-3">
          <span
            class="w-2 h-2 rounded-full shrink-0"
            :class="device.online ? 'bg-green-400' : 'bg-gray-600'"
            :aria-label="device.online ? 'Online' : 'Offline'"
          />
          <span class="flex-1 min-w-0">
            <span class="block text-sm truncate">{{ device.displayName }}</span>
            <span class="block text-xs text-gray-500">{{ roleLabel(device) }}</span>
          </span>
          <button
            v-if="!device.current && device.canRevoke !== false"
            class="people-revoke"
            :disabled="family.busy.value"
            @click="family.revoke(device.id)"
          >
            Revoke
          </button>
        </li>
      </ul>

      <template v-if="!isParentDevice && remoteRequests.length">
        <h3 class="settings-section__heading mt-6">Invited from a parent’s phone</h3>
        <JoinRequestCard
          v-for="request in remoteRequests"
          :key="request.id"
          :request="request"
          :busy="family.isDeciding(request.id)"
          class="mb-3"
          @decide="action => family.decide(request.id, action)"
        />
      </template>
    </template>

    <div v-else class="people-off">
      <p class="text-sm font-medium text-white">The baby monitor is off</p>
      <p class="text-xs text-gray-400">Turn it on for this nursery, then invite a parent's phone from here.</p>
      <button class="control-button text-sm mt-2" @click="emit('open-section', 'nurseries')">Go to Nurseries</button>
    </div>
  </div>
</template>

<style scoped>
.people-revoke {
  @apply text-xs text-red-300 disabled:opacity-50 px-2;
  min-height: 44px;
}

.people-off {
  @apply rounded-2xl bg-gray-800/50 border border-gray-700/60 flex flex-col items-center justify-center text-center gap-2 px-6;
  min-height: 22rem;
}
</style>

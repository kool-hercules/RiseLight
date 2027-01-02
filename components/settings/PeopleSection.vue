<script setup lang="ts">
import { computed } from 'vue'
import { useCodeEntry, useSteady } from '../../composables/useCodeEntry'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import { useNurseryIdentity } from '../../composables/useNurseryIdentity'
import { isInPersonRequest } from '../../utils/pairingSlot'
import FamilyInvites from '../family/FamilyInvites.vue'
import FamilyPeople from '../family/FamilyPeople.vue'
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
// Not while this device is still being put back in its family's place.
const identity = useNurseryIdentity()

const isParentDevice = computed(() => {
  const role = family.credential.value?.role
  return role === 'owner' || role === 'viewer'
})

const devices = computed(() => family.devices.value.filter(device => !device.revokedAt))
const { shown: remoteRequests } = useSteady(() => family.pending.value.filter(request => !isInPersonRequest(request)))
const isWaiting = (id: string): boolean => family.pending.value.some(request => request.id === id)

const entry = useCodeEntry()
const decide = async (id: string, action: 'approve' | 'reject', code?: string): Promise<void> => {
  if (await family.decide(id, action, code)) entry.release(id)
}
</script>

<template>
  <div class="settings-section">
    <template v-if="family.credential.value && !identity.unfinished.value && (enabled || isParentDevice)">
      <FamilyInvites v-if="isParentDevice" @changed="family.refresh" />
      <PairingSlot v-else />

      <h3 v-if="!isParentDevice || devices.length" class="settings-section__heading mt-6">Who has access</h3>
      <p v-if="devices.length === 0 && !isParentDevice" class="text-xs text-gray-500">No parent phones yet.</p>
      <FamilyPeople v-else aria-label="Who has access" />
      <!-- On the nursery the pairing slot shows it. -->
      <p v-if="isParentDevice && family.error.value" class="text-sm text-red-300 mt-3" role="alert">{{ family.error.value }}</p>

      <template v-if="!isParentDevice && remoteRequests.length">
        <h3 class="settings-section__heading mt-6">Invited from a parent’s phone</h3>
        <JoinRequestCard
          v-for="request in remoteRequests"
          :key="request.id"
          :request="request"
          :busy="family.isDeciding(request.id)"
          :gone="!isWaiting(request.id)"
          class="mb-3"
          @decide="(action, code) => decide(request.id, action, code)"
        />
      </template>
    </template>

    <div v-else class="people-off">
      <p class="text-sm font-medium text-white">The baby monitor is off</p>
      <p class="text-xs text-gray-400">Turn it on for this nursery, then invite a parent's phone from here.</p>
      <button class="control-button text-sm mt-2" @click="emit('open-section', 'nurseries')">Go to Baby monitor</button>
    </div>
  </div>
</template>

<style scoped>
.people-off {
  @apply rounded-2xl bg-gray-800/50 border border-gray-700/60 flex flex-col items-center justify-center text-center gap-2 px-6;
  min-height: 22rem;
}
</style>

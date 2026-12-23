<script setup lang="ts">
import { computed } from 'vue'
import type { FamilyDevice } from '../../types/monitor'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import PairingSlot from './PairingSlot.vue'

// Who can watch this nursery. The pairing slot comes first and never changes
// size; the list sits under it and is the last thing in the section, and the
// server returns it oldest first, so a newly approved phone is added at the
// end and nothing above it moves.

defineProps<{ enabled: boolean }>()
const emit = defineEmits<{ 'open-section': [id: 'nurseries'] }>()

const family = useMonitorFamily()

const ROLE_LABEL: Record<FamilyDevice['role'], string> = {
  monitor: 'This nursery',
  owner: 'Owner',
  viewer: 'Can watch'
}

const devices = computed(() => family.devices.value.filter(device => !device.revokedAt))
</script>

<template>
  <div class="settings-section">
    <template v-if="family.credential.value && enabled">
      <PairingSlot />

      <h3 class="settings-section__heading mt-6">Who has access</h3>
      <p v-if="devices.length === 0" class="text-xs text-gray-500">No parent phones yet.</p>
      <ul v-else class="space-y-2" aria-label="Who has access">
        <li v-for="device in devices" :key="device.id" class="flex items-center gap-3 rounded-lg bg-gray-800/70 p-3">
          <span
            class="w-2 h-2 rounded-full shrink-0"
            :class="device.online ? 'bg-green-400' : 'bg-gray-600'"
            :aria-label="device.online ? 'Online' : 'Offline'"
          />
          <span class="flex-1 min-w-0">
            <span class="block text-sm truncate">{{ device.displayName }}</span>
            <span class="block text-xs text-gray-500">{{ ROLE_LABEL[device.role] ?? device.role }}</span>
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

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useMonitorCredential } from '../../composables/useMonitorCredential'
import { useNurseries } from '../../composables/useNurseries'
import type { DeviceCredential } from '../../types/monitor'
import AccountCard from '../family/AccountCard.vue'

// A parent's own account where signing in is set up, help and reset. A nursery has no account.

const emit = defineEmits<{ 'show-help': []; 'reset-settings': [] }>()

// Confirmation gate so the destructive reset can't be triggered with one stray tap.
const confirmingReset = ref(false)

const { credential } = useMonitorCredential()
const parent = computed(() => credential.value && credential.value.role !== 'monitor' ? credential.value : null)
const nurseries = useNurseries()
onMounted(() => { if (parent.value && !nurseries.list.value) void nurseries.refresh(parent.value as DeviceCredential).catch(() => undefined) })

const confirmReset = () => {
  emit('reset-settings')
  confirmingReset.value = false
}
</script>

<template>
  <div class="settings-section">
    <template v-if="parent && nurseries.list.value?.accounts">
      <h3 class="settings-section__heading">Your account</h3>
      <AccountCard :credential="parent" class="mb-8" />
    </template>
    <h3 class="settings-section__heading">Help</h3>
    <button class="control-button w-full text-sm" @click="emit('show-help')">How it works</button>

    <h3 class="settings-section__heading mt-8">Reset</h3>
    <p class="text-xs text-gray-500 mb-3">
      Puts every setting back to how RiseLight started, including the routine, colors, sounds and child lock. It also turns the baby monitor off; paired phones stay paired.
    </p>
    <div class="flex gap-2">
      <button
        v-if="!confirmingReset"
        @click="confirmingReset = true"
        class="flex-1 control-button bg-red-600/80 hover:bg-red-500 px-4 text-sm"
      >
        Reset to Default
      </button>
      <template v-else>
        <button
          @click="confirmReset"
          class="flex-1 control-button bg-red-600 hover:bg-red-500 px-4 text-sm"
        >
          Confirm reset
        </button>
        <button @click="confirmingReset = false" class="flex-1 control-button text-sm">
          Cancel
        </button>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { Settings } from '../../types'

// This device. Family access adds "My devices" (a person's own phones) here.

defineProps<{ settings: Settings }>()
const emit = defineEmits<{ 'update-toggle': [key: 'childLock', enabled: boolean] }>()

const checked = (event: Event): boolean => (event.target as HTMLInputElement).checked
</script>

<template>
  <div class="settings-section">
    <h3 class="settings-section__heading">This device</h3>
    <label class="flex items-center justify-between gap-4 cursor-pointer">
      <span>
        <span class="block text-sm font-medium">Child lock</span>
        <span class="block text-xs text-gray-500 mt-1">
          On: taps don't open controls; hold the top-right corner for 2 seconds to open them. Hold the corner while it's off to turn it on.
        </span>
      </span>
      <input
        type="checkbox"
        role="switch"
        :checked="settings.childLock"
        @change="emit('update-toggle', 'childLock', checked($event))"
        class="chime-toggle shrink-0"
        aria-label="Child lock"
      >
    </label>

    <h3 class="settings-section__heading mt-8">Watch from this device</h3>
    <p class="text-xs text-gray-500 mb-3">Use this phone or tablet as a parent screen for a nursery in your family.</p>
    <NuxtLink to="/monitor/" class="control-button block text-center text-sm">Join a family monitor on this device</NuxtLink>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { Settings } from '../../types'
import { useMonitorCredential } from '../../composables/useMonitorCredential'
import { useStartPage } from '../../composables/useStartPage'
import { getBrowserStorage } from '../../utils/safeStorage'
import { readMonitorOn, readOpensOn, startPage, writeOpensOn } from '../../utils/startPage'
import NurseryToWatch from '../family/NurseryToWatch.vue'

// This device. Family access adds "My devices" (a person's own phones) here.

defineProps<{ settings: Settings }>()
const emit = defineEmits<{ 'update-toggle': [key: 'childLock', enabled: boolean] }>()

const { credential } = useMonitorCredential()
const { isPhoneHere } = useStartPage()
const nursery = computed(() => credential.value?.role === 'monitor')
/** Being changed: the rest shows once that is done. */
const changing = ref(false)
const linked = computed(() => credential.value !== null && !nursery.value)

const storage = getBrowserStorage()
const opensOnRooms = ref(startPage({
  linkedAs: 'parent', monitorOn: readMonitorOn(storage), monitorOff: !readMonitorOn(storage), opensOn: readOpensOn(storage), joining: false, lightUsed: true, phone: isPhoneHere(), browser: !Capacitor.isNativePlatform()
}) === 'rooms')
const setOpensOn = (rooms: boolean): void => {
  writeOpensOn(storage, rooms ? 'rooms' : 'light')
  opensOnRooms.value = rooms
}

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

    <!-- An iPad set up as a nursery always stays on its light. -->
    <template v-if="(nursery || changing) && isPhoneHere()">
      <h3 class="settings-section__heading mt-8">Watch from this device</h3>
      <NurseryToWatch @step="changing = $event">
        <p>This phone is set up as a nursery camera, so it always opens on this night light. Use it to watch instead?</p>
      </NurseryToWatch>
    </template>
    <template v-else-if="!nursery">
      <h3 class="settings-section__heading mt-8">Watch from this device</h3>
      <template v-if="linked">
        <label class="flex items-center justify-between gap-4 cursor-pointer mb-4">
          <span>
            <span class="block text-sm font-medium">Open on my rooms</span>
            <span class="block text-xs text-gray-500 mt-1">
              On: RiseLight starts with your rooms on this device. Off: it starts with this night light.
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            :checked="opensOnRooms"
            @change="setOpensOn(checked($event))"
            class="chime-toggle shrink-0"
            aria-label="Open on my rooms"
          >
        </label>
        <NuxtLink to="/monitor/" class="control-button block text-center text-sm">Watch my rooms now</NuxtLink>
      </template>
      <template v-else>
        <p class="text-xs text-gray-500 mb-3">Use this phone or tablet as a parent screen for a nursery in your family.</p>
        <NuxtLink to="/link/" class="control-button block text-center text-sm">Watch a room on this device</NuxtLink>
      </template>
    </template>
  </div>
</template>

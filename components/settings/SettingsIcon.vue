<script setup lang="ts">
import type { SettingsIconName } from '../../utils/settingsSections'

defineProps<{ name: SettingsIconName }>()
</script>

<template>
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <template v-if="name === 'light'">
      <path d="M9 18h6M10 21h4" />
      <path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1.1 2.2h5c.1-1 .5-1.7 1.1-2.2A6 6 0 0 0 12 3z" />
    </template>
    <template v-else-if="name === 'sound'">
      <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2" />
    </template>
    <template v-else-if="name === 'nursery'">
      <path d="M3 20V8M21 20V8M3 12h18M3 17h18" />
      <path d="M7 12v5M11 12v5M15 12v5M19 12v5" />
    </template>
    <template v-else-if="name === 'people'">
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3.5 19.5c.6-3 2.8-4.8 5.5-4.8s4.9 1.8 5.5 4.8" />
      <circle cx="17" cy="9" r="2.5" />
      <path d="M16 14.6c2.3.1 4 1.6 4.5 4.4" />
    </template>
    <template v-else-if="name === 'device'">
      <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
      <path d="M11 18.5h2" />
    </template>
    <template v-else>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 20c.8-3.6 3.6-5.6 7-5.6s6.2 2 7 5.6" />
    </template>
  </svg>
</template>

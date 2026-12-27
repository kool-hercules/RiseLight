<script setup lang="ts">
import { onBeforeUnmount } from 'vue'
import { useAlarmHere } from '../../composables/useAlarmHere'

// Says so where no alarm rings: on an iPad, unless a parent wants it to, and on
// a nursery always. Shows nothing on any other device.
const LOOK_EVERY_MS = 5_000
const { quiet, ipad, ringOnIpad, setRingOnIpad, recheck } = useAlarmHere()
const look = (): void => { void recheck().catch(() => undefined) }
look()
const timer = setInterval(look, LOOK_EVERY_MS)
onBeforeUnmount(() => clearInterval(timer))
</script>

<template>
  <div v-if="quiet || ipad" class="alarm-here" data-testid="alarm-here">
    <p v-if="quiet === 'nursery'" role="status">No alarm rings here: this device is a nursery. Watch from another device.</p>
    <template v-else>
      <p role="status">{{ ringOnIpad ? 'This iPad rings if the sound is lost. Keep it away from the baby.' : 'This iPad won’t ring if the sound is lost. It only shows that on this screen.' }}</p>
      <button role="switch" :aria-checked="ringOnIpad" @click="setRingOnIpad(!ringOnIpad)">Ring on this iPad: {{ ringOnIpad ? 'On' : 'Off' }}</button>
    </template>
  </div>
</template>

<style scoped>
.alarm-here { @apply order-first basis-full mx-auto flex max-w-md flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-xl bg-black/45 px-3 py-1.5 text-center text-xs text-white; }
.alarm-here button { @apply min-h-[2.75rem] rounded-full bg-white/15 px-4 text-sm; touch-action: manipulation; }
.alarm-here button[aria-checked='true'] { @apply bg-blue-600; }
.alarm-here button:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
</style>

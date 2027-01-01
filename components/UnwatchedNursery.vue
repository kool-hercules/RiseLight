<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { OtherTabError, useNurseryToWatch } from '../composables/useNurseryToWatch'
import { deviceHere } from '../composables/useStartPage'

// In the parent controls of a nursery no phone is linked to, in a browser:
// finish it, or let it be just a night light again.

const emit = defineEmits<{ 'set-up': [] }>()
const { stopIfUnwatched } = useNurseryToWatch()
const device = deviceHere()

const busy = ref(false)
const problem = ref<string | null>(null)
let disposed = false
onBeforeUnmount(() => { disposed = true })

const stop = async (): Promise<void> => {
  if (busy.value) return
  busy.value = true
  problem.value = null
  try {
    const found = await stopIfUnwatched()
    if (found !== 'done' && !disposed) {
      problem.value = found === 'linked'
        ? 'A phone can watch this room now, so nothing has changed.'
        : 'Couldn’t reach RiseLight, so nothing has changed. Check your connection and try again.'
    }
  } catch (cause) {
    if (!disposed) {
      problem.value = cause instanceof OtherTabError
        ? cause.known
          ? 'RiseLight is open in another tab of this browser. Close it there first.'
          : 'This browser can’t tell whether RiseLight is open in another tab, so nothing has changed.'
        : 'That didn’t work, so nothing has changed. Reload this page and try again.'
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="unwatched" aria-label="Baby monitor" data-testid="unwatched">
    <p class="font-medium">No phone is linked to this baby monitor</p>
    <p class="mt-1 text-sm text-white/80">Nobody can watch through this {{ device }} yet. Finish setting it up with your phone, or use it as just a night light.</p>
    <p v-if="problem" class="mt-2 text-sm text-amber-300" role="alert">{{ problem }}</p>
    <button class="unwatched__main" :disabled="busy" @click="emit('set-up')">Set up baby monitor</button>
    <button class="control-button mt-2 w-full" :disabled="busy" @click="stop">{{ busy ? 'One moment…' : 'Just a night light' }}</button>
  </section>
</template>

<style scoped>
.unwatched { @apply rounded-xl bg-black/40 px-4 py-3; }
.unwatched__main { @apply mt-3 w-full rounded-lg bg-blue-600 font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-60; min-height: 48px; }
</style>

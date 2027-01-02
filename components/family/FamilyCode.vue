<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'

// For a family on the home Wi-Fi alone: what its owner sends to be let on to LiveKit
// (HOSTING.md, "Letting a family watch away from home"). It opens nothing by itself.

const props = defineProps<{ code: string }>()
const copied = ref<boolean | null>(null)
let timer: ReturnType<typeof setTimeout> | undefined
onBeforeUnmount(() => clearTimeout(timer))

const copy = async (): Promise<void> => {
  copied.value = await navigator.clipboard.writeText(props.code).then(() => true, () => false)
  clearTimeout(timer)
  timer = setTimeout(() => { copied.value = null }, 3000)
}
</script>

<template>
  <section class="border-t border-white/10 mt-6 pt-4" aria-label="Family code" data-testid="family-code">
    <div class="flex items-center gap-3">
      <p class="min-w-0 flex-1 text-sm">
        Family code
        <span class="block text-xs text-gray-400 break-all select-all">{{ code }}</span>
      </p>
      <button class="control-button text-sm shrink-0" aria-live="polite" @click="copy">{{ copied ? 'Copied' : 'Copy' }}</button>
    </div>
    <p v-if="copied === false" class="text-sm text-red-300 mt-2" role="alert">Couldn’t copy it. Press and hold the code instead.</p>
    <p class="text-xs text-gray-400 mt-2">RiseLight watches on your home Wi-Fi. If we’ve offered to turn on watching away from home, send us this code.</p>
  </section>
</template>

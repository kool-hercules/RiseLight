<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue'
import { joinLinkNotice } from '../../utils/joinInvite'

// Over whatever is running (the light, the nursery's camera, a live view),
// which carries on underneath. Goes away by itself: a nursery device may have
// nobody awake in front of it.

const SHOWN_MS = 15_000
let timer: ReturnType<typeof setTimeout> | null = null

const dismiss = (): void => {
  if (timer) clearTimeout(timer)
  timer = null
  joinLinkNotice.value = false
}
watch(joinLinkNotice, shown => {
  if (timer) clearTimeout(timer)
  timer = shown ? setTimeout(dismiss, SHOWN_MS) : null
}, { immediate: true })
onBeforeUnmount(dismiss)
</script>

<template>
  <div v-if="joinLinkNotice" class="join-link-notice" role="status">
    <p>This device is already in a family, so the invitation wasn’t used. Open it on the phone you want to add.</p>
    <button class="join-link-notice__ok" @click.stop="dismiss">OK</button>
  </div>
</template>

<style scoped>
.join-link-notice {
  @apply fixed left-4 right-4 mx-auto max-w-sm flex items-center gap-3 rounded-2xl bg-[#111827] text-sm text-gray-200 p-4 shadow-2xl;
  z-index: 60;
  top: calc(max(1rem, env(safe-area-inset-top)) + 3.5rem);
}
.join-link-notice__ok { @apply text-blue-300 px-2 shrink-0; min-height: 44px; }
</style>

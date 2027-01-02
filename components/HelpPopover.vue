<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { Stage } from '../utils/stages'
import StagePictures from './StagePictures.vue'
import ScrollMore from './ScrollMore.vue'

defineProps<{ stages: readonly Stage[] }>()
const emit = defineEmits<{ close: [] }>()

// Move focus into the card so keyboard/VoiceOver users land inside it.
const titleRef = ref<HTMLElement | null>(null)
onMounted(() => titleRef.value?.focus())
</script>

<template>
  <div class="help-scrim" @click="emit('close')">
    <div class="help" role="dialog" aria-modal="true" aria-labelledby="help-title" data-testid="how-it-works" @click.stop>
      <ScrollMore />
      <header class="help__top">
        <h2 id="help-title" ref="titleRef" tabindex="-1" class="help__title">How it works</h2>
        <button class="help__close" aria-label="Close" @click="emit('close')">
          <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </header>

      <p class="help__text">Your child does what the bunny does. “Almost time” still means rest in bed.</p>
      <StagePictures :stages="stages" />

      <h3 class="help__heading">How it fits together</h3>
      <ol class="help__steps">
        <li><b>Leave it open in the room.</b> Keep the screen on and plugged in. Once it has loaded, it works without internet.</li>
        <li><b>Set your times.</b> The light and the bunny change by themselves, every day.</li>
        <li><b>Turn on Child lock.</b> Hold the top-right corner for 2 seconds to lock the screen. Hold it again to open your controls. On an iPad, Guided Access also keeps little fingers in the app.</li>
        <li><b>Add the baby monitor if you want it.</b> Watch and listen from the RiseLight app on your iPhone. It’s in Settings, under Baby monitor.</li>
      </ol>
      <button class="help__done" @click="emit('close')">Got it</button>
    </div>
  </div>
</template>

<style scoped>
.help-scrim {
  container: room / size;
  @apply fixed inset-0 z-50 flex bg-black/60;
  padding: max(.75rem, env(safe-area-inset-top)) max(.75rem, env(safe-area-inset-right)) max(.75rem, env(safe-area-inset-bottom)) max(.75rem, env(safe-area-inset-left));
}
.help { --more-over: #0b101a; @apply m-auto flex max-h-full w-full flex-col overflow-y-auto overscroll-contain rounded-2xl border border-white/15 bg-[#0b101a] p-4 text-white shadow-2xl sm:p-6; max-width: 60rem; }
.help__top { @apply flex items-center justify-between gap-3; }
.help__title { @apply font-semibold outline-none; font-size: 1.625rem; font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif; }
.help__close { @apply flex shrink-0 items-center justify-center text-white/70 hover:text-white; width: 44px; height: 44px; }
.help__text { @apply mb-4 mt-1 text-white/80; }
.help__heading { @apply mb-2 mt-6 text-lg font-semibold; }
.help__steps { @apply list-decimal space-y-2 pl-5 text-white/80; }
.help__steps b { @apply font-semibold text-white; }
.help__done { @apply mt-5 w-full rounded-2xl bg-[#ffe6c7] font-semibold text-[#27180e] hover:bg-white; min-height: 48px; }
@container room (min-width: 50rem) and (max-height: 48rem) {
  .help { padding-block: .75rem; }
  .help__heading, .help__done { margin-top: .75rem; }
}
</style>

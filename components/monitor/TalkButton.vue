<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { useMonitorViewer } from '../../composables/useMonitorViewer'
import { useTalk } from '../../composables/useTalk'

// Under a room's picture: hold it, and the child hears you from the iPad. Only
// there once that iPad has said that it can play a voice.
const props = defineProps<{ viewer: ReturnType<typeof useMonitorViewer>; name: string }>()
const talk = useTalk(props.viewer)

// VoiceOver, and others that press for somebody, can't hold: their double tap is a
// press that ends as it begins, or a click with no press at all. The first one
// starts and the next one stops. No finger is that fast.
const AT_ONCE_MS = 40
/** The click that follows a press belongs to it. */
const CLICK_AFTER_MS = 1_000
const stays = ref(false)
watch(talk.phase, phase => { if (phase === 'off') stays.value = false }, { flush: 'sync' })
const words = computed(() => stays.value && talk.phase.value === 'heard' ? 'Talking. Tap to stop' : talk.words.value)

// A finger that slides off the button still holds it. Only the end of that very touch lets go.
let pointer: number | null = null
let pressedAt = -Infinity
let pointerAt = -Infinity
const ENDS = ['pointerup', 'pointercancel'] as const
const letGo = (event?: Event): void => {
  if (event instanceof PointerEvent && event.pointerId !== pointer) return
  pointer = null
  for (const type of ENDS) window.removeEventListener(type, letGo, true)
  // By the events' own times: on a busy page a quick tap may be heard of all at once.
  if (event) pointerAt = event.timeStamp
  if (event?.type === 'pointerup' && pointerAt - pressedAt < AT_ONCE_MS && talk.phase.value !== 'off') stays.value = true
  else talk.release()
}
/** Whether this press is the one that stops. */
const stop = (): boolean => {
  if (!stays.value) return false
  talk.release()
  return true
}
const hold = (event: PointerEvent): void => {
  if (event.button !== 0 || pointer !== null) return
  pointer = event.pointerId
  for (const type of ENDS) window.addEventListener(type, letGo, true)
  pressedAt = event.timeStamp
  if (!stop()) talk.press()
}
const click = (event: MouseEvent): void => {
  if (pointer !== null || event.timeStamp - pointerAt < CLICK_AFTER_MS || stop()) return
  talk.press()
  stays.value = talk.phase.value !== 'off'
}
const isKey = (event: KeyboardEvent): boolean => event.key === ' ' || event.key === 'Enter'
const keyDown = (event: KeyboardEvent): void => {
  if (!isKey(event)) return
  event.preventDefault()
  if (!event.repeat && !stop()) talk.press()
}
const keyUp = (event: KeyboardEvent): void => {
  if (!isKey(event)) return
  // Or it would be a click as well.
  event.preventDefault()
  talk.release()
}
onBeforeUnmount(() => letGo())
</script>

<template>
  <div v-if="talk.offered.value" class="talk">
    <button
      class="talk__button" :class="`talk__button--${talk.phase.value}`" type="button" data-testid="talk"
      :aria-label="`${words}: ${name}`" :aria-pressed="talk.phase.value !== 'off'"
      @pointerdown="hold" @click="click" @keydown="keyDown" @keyup="keyUp" @blur="talk.release" @contextmenu.prevent
    >
      <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="2" width="6" height="10" rx="3" fill="currentColor" /><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
      <span class="talk__words">{{ words }}</span>
      <!-- As phones show it: something listens. -->
      <span v-if="talk.microphoneOn.value" class="talk__on" aria-hidden="true" data-testid="talk-microphone" />
    </button>
    <p class="sr-only" role="status">{{ talk.phase.value === 'heard' || talk.phase.value === 'unheard' ? words : '' }}</p>
  </div>
</template>

<style scoped>
/* Always as large, whatever it says: nothing may move under a finger that holds it. */
.talk { @apply flex w-full shrink-0 justify-center px-3 py-1; }
.talk__button { @apply relative flex w-full max-w-sm items-center justify-center gap-2 rounded-full bg-white/15 px-8 text-sm font-semibold leading-tight text-white; height: 3.25rem; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent; }
.talk__button svg { @apply h-5 w-5 shrink-0; }
.talk__words { @apply min-w-0; overflow-wrap: anywhere; }
.talk__button--opening { @apply bg-blue-600; }
.talk__button--heard { @apply bg-green-600; }
.talk__button--unheard { @apply bg-amber-400 text-gray-900; }
.talk__on { @apply absolute right-4 h-2.5 w-2.5 rounded-full bg-red-600 ring-2 ring-white; }
@media (orientation: landscape) and (max-height: 500px) {
  .talk { @apply px-1 py-0.5; }
  .talk__button { @apply px-6 text-xs; height: 44px; }
  .talk__on { @apply right-2; }
}
</style>

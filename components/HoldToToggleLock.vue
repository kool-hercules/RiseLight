<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'

// The child-lock switch: an invisible 88px target in the top-right corner of
// the kid screen. A 2-second press (pointer, or Enter/Space on a keyboard)
// TOGGLES the lock, with a progress ring so it's discoverable; moving the
// finger more than 10px cancels, so a toddler swiping the screen never gets
// in. It never opens the parent controls by holding. With the lock off, a
// short tap on it reveals them like a tap anywhere (the click that ends a
// completed hold is swallowed, so toggling never also opens them); with the
// lock on, short taps do nothing.

const props = defineProps<{ locked: boolean }>()
const emit = defineEmits<{ toggle: []; reveal: [] }>()

const HOLD_MS = 2000
const ICON_MS = 1500
const MOVE_TOLERANCE_PX = 10

const holding = ref(false)
// The state the last completed hold switched to; drives the brief lock icon.
const toggledTo = ref<'locked' | 'unlocked' | null>(null)

let timer: ReturnType<typeof setTimeout> | null = null
let iconTimer: ReturnType<typeof setTimeout> | null = null
let origin: { x: number; y: number } | null = null
let keyHeld = false
// A hold just completed: the release that follows must not count as a tap.
let swallowRelease = false

const cancel = (): void => {
  holding.value = false
  origin = null
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
}

const showIcon = (state: 'locked' | 'unlocked'): void => {
  if (iconTimer) {
    clearTimeout(iconTimer)
  }
  toggledTo.value = state
  iconTimer = setTimeout(() => {
    toggledTo.value = null
    iconTimer = null
  }, ICON_MS)
}

const begin = (): void => {
  cancel()
  holding.value = true
  timer = setTimeout(() => {
    const next = props.locked ? 'unlocked' : 'locked'
    cancel()
    swallowRelease = true
    showIcon(next)
    emit('toggle')
  }, HOLD_MS)
}

const onPointerDown = (event: PointerEvent): void => {
  event.preventDefault()
  try {
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  } catch {
    // Capture is best-effort; the move/up handlers still work without it.
  }
  swallowRelease = false
  begin()
  origin = { x: event.clientX, y: event.clientY }
}

const onPointerMove = (event: PointerEvent): void => {
  if (!origin) {
    return
  }
  if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > MOVE_TOLERANCE_PX) {
    cancel()
  }
}

const onKeyDown = (event: KeyboardEvent): void => {
  if (event.key !== 'Enter' && event.key !== ' ') {
    return
  }
  // Stop the page shortcuts (Space = start/stop) from also seeing this key,
  // and the browser's own click on Enter/Space.
  event.stopPropagation()
  event.preventDefault()
  if (!event.repeat && !holding.value) {
    swallowRelease = false
    keyHeld = true
    begin()
  }
}

const onKeyUp = (event: KeyboardEvent): void => {
  if (event.key !== 'Enter' && event.key !== ' ') {
    return
  }
  event.stopPropagation()
  event.preventDefault()
  const wasHeld = keyHeld
  const completed = swallowRelease
  keyHeld = false
  swallowRelease = false
  cancel()
  // A short key press is a tap: opens the controls when unlocked.
  if (wasHeld && !completed && !props.locked) {
    emit('reveal')
  }
}

const onBlur = (): void => {
  keyHeld = false
  cancel()
}

const onClick = (): void => {
  if (swallowRelease) {
    swallowRelease = false
    return
  }
  if (!props.locked) {
    emit('reveal')
  }
}

const label = computed(() =>
  props.locked ? 'Hold for 2 seconds to unlock the screen' : 'Hold for 2 seconds to lock the screen'
)

onBeforeUnmount(() => {
  cancel()
  if (iconTimer) {
    clearTimeout(iconTimer)
  }
})
</script>

<template>
  <button
    type="button"
    class="hold-target"
    :class="{ 'hold-target--holding': holding }"
    :aria-label="label"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="cancel"
    @pointercancel="cancel"
    @lostpointercapture="cancel"
    @keydown="onKeyDown"
    @keyup="onKeyUp"
    @blur="onBlur"
    @click.stop="onClick"
    @contextmenu.prevent
  >
    <svg v-if="holding" class="hold-ring" viewBox="0 0 36 36" aria-hidden="true">
      <circle cx="18" cy="18" r="16" class="hold-ring__track" />
      <circle cx="18" cy="18" r="16" class="hold-ring__fill" />
    </svg>
    <svg
      v-else-if="toggledTo"
      class="hold-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      :data-state="toggledTo"
    >
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path v-if="toggledTo === 'locked'" d="M8 11V7a4 4 0 018 0v4" />
      <path v-else d="M8 11V7a4 4 0 017.5-2" />
    </svg>
    <span v-if="toggledTo" class="sr-only" role="status">
      {{ toggledTo === 'locked' ? 'Screen locked' : 'Screen unlocked' }}
    </span>
  </button>
</template>

<style scoped>
.hold-target {
  position: fixed;
  z-index: 15;
  top: env(safe-area-inset-top, 0px);
  right: env(safe-area-inset-right, 0px);
  width: 88px;
  height: 88px;
  display: flex;
  /* Indicators sit under the dim clock, which shares this corner. */
  align-items: flex-end;
  justify-content: center;
  background: transparent;
  border: 0;
  padding: 0 0 6px;
  color: rgba(255, 255, 255, 0.55);
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  -webkit-tap-highlight-color: transparent;
  touch-action: none;
  outline: none;
}

.hold-target:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.4);
  outline-offset: -4px;
  border-radius: 12px;
}

.hold-ring {
  width: 2.25rem;
  height: 2.25rem;
  transform: rotate(-90deg);
  pointer-events: none;
}

.hold-icon {
  width: 1.5rem;
  height: 1.5rem;
  margin-bottom: 0.375rem;
  pointer-events: none;
}

.hold-ring__track {
  fill: none;
  stroke: rgba(255, 255, 255, 0.15);
  stroke-width: 3;
}

.hold-ring__fill {
  fill: none;
  stroke: rgba(255, 255, 255, 0.7);
  stroke-width: 3;
  stroke-linecap: round;
  stroke-dasharray: 100.53;
  stroke-dashoffset: 100.53;
  animation: hold-fill 2s linear forwards;
}

@keyframes hold-fill {
  to { stroke-dashoffset: 0; }
}

@media (prefers-reduced-motion: reduce) {
  .hold-ring__fill {
    animation-timing-function: steps(2, end);
  }
}
</style>

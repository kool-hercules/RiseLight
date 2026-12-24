<script setup lang="ts">
import type { NurseryStatus } from '../utils/nurseryStatus'

// Which nursery this is and whether it works, on the light itself: large
// enough to read from the door, and no brighter than the clock, whose colour
// and opacity it shares. Taps pass through to the screen underneath.

defineProps<{
  name: string | null
  status: NurseryStatus
  /** Somebody asked "Which iPad is this?" on their phone. */
  identifying: boolean
  color: string
  opacity: string
  /** The idle clock's few pixels, lit or not: this text is larger and stays all night. */
  drift?: string
}>()
</script>

<template>
  <div class="nameplate" :style="{ color, opacity, transform: drift }" role="status" data-testid="nameplate" :data-tone="status.tone">
    <p v-if="name" class="nameplate__name">{{ name }}</p>
    <p class="nameplate__title" :class="{ 'nameplate__title--attention': status.tone === 'attention' }">
      <span class="nameplate__dot" :class="`nameplate__dot--${status.tone}`" aria-hidden="true" />{{ status.title }}
    </p>
    <p class="nameplate__detail" :class="{ 'nameplate__detail--attention': status.tone === 'attention' }">{{ status.detail }}</p>
  </div>
  <div v-if="identifying" class="identify" role="alert" data-testid="identify">
    <!-- As dim as the clock: the size is what makes it readable. -->
    <div :style="{ color, opacity }">
      <p class="identify__lead">This is</p>
      <p class="identify__name">{{ name ?? 'this nursery' }}</p>
    </div>
  </div>
</template>

<style scoped>
.nameplate {
  position: absolute;
  z-index: 10;
  /* Under the status badges, clear of the clock and the corner lock. */
  top: calc(max(1rem, env(safe-area-inset-top, 1rem)) + 2rem);
  left: max(1.25rem, env(safe-area-inset-left, 1.25rem));
  max-width: min(70vw, 44rem);
  font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif;
  line-height: 1.15;
  pointer-events: none;
  transition: transform 2s ease, opacity 1s ease, color 1s ease;
}
.nameplate__name {
  font-size: clamp(1.75rem, 6vmin, 3.5rem);
  font-weight: 600;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.nameplate__title { font-size: clamp(1.125rem, 3.4vmin, 2rem); font-weight: 500; margin-top: 0.35rem; }
.nameplate__title--attention { color: #fbbf24; font-size: clamp(1.5rem, 4.6vmin, 2.75rem); }
.nameplate__detail { font-size: clamp(0.875rem, 2.2vmin, 1.25rem); margin-top: 0.25rem; }
.nameplate__detail--attention { font-size: clamp(1.125rem, 3.2vmin, 1.875rem); }
.nameplate__dot { display: inline-block; width: 0.5em; height: 0.5em; border-radius: 50%; margin-right: 0.4em; border: 2px solid currentColor; }
.nameplate__dot--unsure { border-style: dotted; }
.nameplate__dot--live { background: #f87171; border-color: #f87171; }
.nameplate__dot--attention { background: currentColor; }

/* Black, so the name is the only light it adds, and only for a moment. */
.identify {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  text-align: center;
  background: #000;
  font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif;
  pointer-events: none;
}
.identify__lead { font-size: clamp(1.25rem, 4vmin, 2.5rem); }
.identify__name { font-size: clamp(3rem, 15vmin, 10rem); font-weight: 700; line-height: 1.05; overflow-wrap: anywhere; }

@media (prefers-reduced-motion: reduce) {
  .nameplate { transition: none; }
}
</style>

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
    <!-- Not read out: it counts minutes while it checks. -->
    <p class="nameplate__detail" :class="{ 'nameplate__detail--attention': status.tone === 'attention' }" :aria-live="status.tone === 'unsure' ? 'off' : undefined">{{ status.detail }}</p>
    <p v-if="status.notice" class="nameplate__detail nameplate__notice">{{ status.notice }}</p>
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
/* Beside or above the kid picture (KidScene.vue), never over it: on the bright
   morning painting this text would vanish, warnings included. The sizes come
   from the room that is left, and only the name may be cut short.
   e2e/nameplate.spec.ts measures it. */
.nameplate {
  --picture: min(100vw - 1rem, 100vh - 4.5rem, 40rem);
  --top: calc(max(1rem, env(safe-area-inset-top, 1rem)) + 2.5rem);
  --left: max(1.25rem, env(safe-area-inset-left, 1.25rem));
  /* Between the clock and the picture, less the drift. */
  --room: calc((100vh - 4.5rem - var(--picture)) / 2 + 3.5rem - var(--top) - 0.5rem);
  position: absolute;
  z-index: 10;
  /* Under the status badges and the clock. */
  top: var(--top);
  left: var(--left);
  max-width: calc(100vw - 2 * var(--left));
  font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif;
  line-height: 1.15;
  pointer-events: none;
  transition: transform 2s ease, opacity 1s ease, color 1s ease;
}
.nameplate__name {
  font-size: min(clamp(1.75rem, 6vmin, 3.5rem), var(--room) * 0.25);
  font-weight: 600;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 1;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.nameplate__title { font-size: min(clamp(1.125rem, 3.4vmin, 2rem), var(--room) * 0.18); font-weight: 500; margin-top: 0.25rem; }
/* The longest warning fits on one line of a phone. */
.nameplate__title--attention { color: #fbbf24; font-size: min(clamp(1.25rem, 4.6vmin, 2.75rem), var(--room) * 0.18, (100vw - 2 * var(--left)) / 19); }
.nameplate__detail { font-size: min(clamp(0.875rem, 2.2vmin, 1.25rem), var(--room) * 0.125); margin-top: 0.125rem; }
.nameplate__detail--attention { font-size: min(clamp(0.875rem, 3.2vmin, 1.875rem), var(--room) * 0.125); }
.nameplate__dot { display: inline-block; width: 0.5em; height: 0.5em; border-radius: 50%; margin-right: 0.4em; border: 2px solid currentColor; }
.nameplate__dot--unsure { border-style: dotted; }
.nameplate__dot--live { background: #f87171; border-color: #f87171; }
.nameplate__dot--attention { background: currentColor; }

/* Under the picture, where there is room for it whatever else is said above. */
@media (orientation: portrait) and (max-aspect-ratio: 77/100) {
  .nameplate__notice {
    position: absolute;
    top: calc(100vh - var(--top) - max(1.25rem, env(safe-area-inset-bottom, 1.25rem)) - 3.5rem);
    width: calc(100vw - 2 * var(--left));
    font-size: clamp(0.875rem, 2.2vmin, 1.25rem);
  }
}

/* On its side: the strip to the left of the picture, as far down as it needs. */
@media (orientation: landscape) {
  .nameplate {
    /* The line drawing (KidSceneLines.vue) is wider, with nothing in its first tenth or so. */
    --drawing: min(78vw, 70vh * 4 / 3);
    --strip: calc(min((100vw - var(--picture)) / 2, (100vw - var(--drawing)) / 2 + var(--drawing) * 0.095) - var(--left) - 0.75rem);
    max-width: var(--strip);
    overflow-wrap: anywhere;
  }
  .nameplate__name { font-size: clamp(1.5rem, 4vmin, 2rem); -webkit-line-clamp: 4; }
  /* The longest single word, "Reconnecting…", fits on a line. */
  .nameplate__title { font-size: min(clamp(1rem, 2.8vmin, 1.375rem), var(--strip) / 9); }
  .nameplate__detail { font-size: 1rem; }
}
@media (orientation: landscape) and (max-height: 500px) {
  .nameplate__name { -webkit-line-clamp: 2; }
  .nameplate__detail { font-size: 0.875rem; }
}
/* A nearly square window (iPad split view) leaves no room beside the picture:
   the text goes over it, on black. */
@media (min-aspect-ratio: 77/100) and (max-aspect-ratio: 125/100) {
  .nameplate { max-width: calc(100vw - 2 * var(--left)); padding: 0.5rem 0.75rem; border-radius: 0.75rem; background: #000; }
  .nameplate__name { font-size: 1.75rem; -webkit-line-clamp: 1; }
  .nameplate__title { font-size: 1.25rem; }
  .nameplate__detail { font-size: 1rem; }
}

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

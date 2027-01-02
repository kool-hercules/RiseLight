<script setup lang="ts">
import type { Stage } from '../utils/stages'
import { BEDROOM_ART, BEDROOM_SIZES } from '../utils/bedroomArt'

// The four parts of the routine, as the bunny shows them to the child.
defineProps<{
  stages: readonly Stage[]
  /** The one on now. */
  current?: string | null
  /** The room is dark: bright pictures would light it up. */
  dim?: boolean
}>()
</script>

<template>
  <div class="stages">
    <ol class="stages__grid" :class="{ 'stages__grid--dim': dim }">
      <li v-for="stage in stages" :key="stage.key" class="stages__one" :data-stage="stage.key" :aria-current="current === stage.key ? 'step' : undefined">
        <img class="stages__picture" :srcset="BEDROOM_ART[stage.key]" :sizes="BEDROOM_SIZES" alt="" decoding="async" draggable="false">
        <div class="stages__words">
          <p class="stages__time">{{ stage.time }}</p>
          <p class="stages__name">{{ stage.label }}</p>
          <p class="stages__line">{{ stage.line }}</p>
          <slot :stage="stage" />
        </div>
      </li>
    </ol>
  </div>
</template>

<style scoped>
.stages { container-type: inline-size; }
.stages__grid { @apply grid gap-3; grid-template-columns: minmax(0, 1fr); }
.stages__one { @apply overflow-hidden rounded-2xl bg-[#111827] text-left; }
.stages__one[aria-current] { box-shadow: 0 0 0 2px #ffe6c7; }
.stages__picture { @apply block w-full; aspect-ratio: 1; }
.stages__grid--dim .stages__picture { filter: brightness(.45); }
.stages__words { @apply px-3 py-3; overflow-wrap: anywhere; }
.stages__time { @apply text-sm tabular-nums text-[#ffe6c7]; }
.stages__name { @apply font-semibold text-white; font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif; }
.stages__line { @apply text-sm text-white/80; }
@container (min-width: 17rem) { .stages__grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@container (min-width: 40rem) { .stages__grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
/* Four in a row on a short screen: the pictures give way, never the words.
   `room` is the screen they are on, which lays them out in a column. */
@container room (min-width: 50rem) {
  .stages { display: flex; flex-direction: column; flex: 0 1 auto; min-height: var(--stages-least, 9.25rem); }
  .stages__grid { min-height: 0; grid-template-rows: minmax(0, 1fr); }
  .stages__one { display: flex; flex-direction: column; min-height: 0; }
  /* The window and the bunny stay in the picture. */
  .stages__picture { flex: 0 1 auto; min-height: 0; object-fit: cover; object-position: 50% 35%; }
  .stages__words { flex: none; }
  /* All four equally tall, however many words are below. */
  @supports (grid-template-rows: subgrid) {
    .stages__grid { row-gap: 0; grid-template-rows: minmax(0, 1fr) auto; }
    .stages__one { display: grid; grid-row: span 2; grid-template-rows: subgrid; }
    .stages__picture { max-height: 100%; }
  }
}
</style>

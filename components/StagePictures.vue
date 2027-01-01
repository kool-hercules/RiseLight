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
</style>

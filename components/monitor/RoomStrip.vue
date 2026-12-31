<script setup lang="ts">
import RoomVolume from './RoomVolume.vue'

// Above a room's picture: which room, whether it is live, its volume and its mute switch.
defineProps<{
  /** Its ID, for its volume. Null for a room that is gone, or not known yet. */
  room: string | null
  name: string
  status: string
  tone: 'good' | 'waiting' | 'bad'
  /** Whether the parent muted it. Null until its sound has started here, and for a room that is gone. */
  muted: boolean | null
}>()
defineEmits<{ mute: [] }>()
</script>

<template>
  <header class="room-strip">
    <div class="room-strip__title">
      <p class="room-strip__name" data-testid="room-name">{{ name }}</p>
      <p class="room-strip__status" role="status"><span class="room-strip__dot" :class="`room-strip__dot--${tone}`" aria-hidden="true" />{{ status }}</p>
    </div>
    <slot />
    <!-- Together, also on a line of their own. -->
    <div class="room-strip__heard">
      <RoomVolume v-if="room" :room="room" :name="name" />
      <button v-if="muted !== null" class="room-strip__mute" :class="{ 'room-strip__mute--muted': muted }" :aria-label="muted ? `Muted. Unmute ${name}` : `Mute ${name}`" @click="$emit('mute')">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 7.5v5h3l4 3.5V4L6 7.5z" fill="currentColor" /><path :d="muted ? 'M13 8l4 4m0-4l-4 4' : 'M13 7q2 3 0 6M15.5 5q3.5 5 0 10'" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
        <span class="room-strip__label">{{ muted ? 'Muted' : 'Mute' }}</span>
      </button>
    </div>
  </header>
</template>

<style scoped>
/* Where the buttons leave the name no room, they go on a line of their own. */
.room-strip { @apply flex shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 px-3 py-1; container: room-strip / inline-size; }
.room-strip__title { @apply min-w-0; flex: 1 1 7.5rem; }
.room-strip__name { @apply truncate font-semibold leading-tight; }
.room-strip__status { @apply text-xs leading-tight text-white/85; overflow-wrap: anywhere; }
.room-strip__dot { @apply mr-1.5 inline-block h-2 w-2 rounded-full; }
.room-strip__dot--good { @apply bg-green-500; }
.room-strip__dot--waiting { @apply bg-amber-500; }
.room-strip__dot--bad { @apply bg-red-500; }
.room-strip__heard { @apply flex shrink-0 gap-2; }
.room-strip__mute { @apply flex min-h-[2.75rem] shrink-0 items-center gap-1.5 rounded-full bg-white/15 px-3 text-xs font-semibold; touch-action: manipulation; }
.room-strip__mute--muted { @apply bg-white text-gray-900; }
.room-strip__mute svg { @apply h-5 w-5; }
/* On its side the height belongs to the picture: one slim line. */
@media (orientation: landscape) and (max-height: 500px) {
  .room-strip { @apply gap-x-1.5 px-2 py-0.5; }
  .room-strip__heard { @apply gap-1.5; }
  .room-strip__title { @apply flex flex-wrap items-baseline gap-x-2; }
  .room-strip__name { @apply max-w-full text-sm; }
  /* Seen small, and still easy to hit. */
  .room-strip__mute { @apply relative px-2.5; min-height: 1.75rem; }
  .room-strip__mute::after { content: ''; @apply absolute inset-x-0; inset-block: calc((1.75rem - 44px) / 2); }
  .room-strip__mute svg { @apply h-4 w-4; }
}
</style>

<script setup lang="ts">
import { computed } from 'vue'
import { LISTEN_BOOST_LABELS, LISTEN_BOOSTS, roomBoost, setRoomBoost, type ListenBoost } from '../../utils/listenBoost'

// In a room's line, beside its mute button: how loud this room is heard on this
// device. The phone's own list opens over it, so VoiceOver and large text are
// the phone's too. Its viewer follows by itself (useMonitorViewer.ts).
const props = defineProps<{ room: string; name: string }>()
const volume = computed(() => roomBoost(props.room))
const step = computed(() => LISTEN_BOOSTS.indexOf(volume.value))
const choose = (event: Event): void => setRoomBoost(props.room, (event.target as HTMLSelectElement).value as ListenBoost)
</script>

<template>
  <label class="room-volume" data-testid="room-volume">
    <svg viewBox="0 0 20 20" aria-hidden="true"><rect v-for="(_, at) in LISTEN_BOOSTS" :key="at" :x="2 + at * 4.3" :y="13 - at * 3.3" width="3" :height="4 + at * 3.3" rx="1" fill="currentColor" :opacity="at <= step ? 1 : .3" /></svg>
    <span class="room-volume__word" aria-hidden="true">Volume</span>
    <select :aria-label="`Volume of ${name}`" :value="volume" @change="choose">
      <option v-for="boost in LISTEN_BOOSTS" :key="boost" :value="boost">{{ LISTEN_BOOST_LABELS[boost] }}</option>
    </select>
  </label>
</template>

<style scoped>
.room-volume { @apply relative flex min-h-[2.75rem] min-w-[2.75rem] shrink-0 items-center justify-center gap-1.5 rounded-full bg-white/15 px-3 text-xs font-semibold; touch-action: manipulation; }
.room-volume svg { @apply h-5 w-5; }
.room-volume select { @apply absolute inset-0 h-full w-full cursor-pointer text-gray-900 opacity-0; font-size: 16px; }
.room-volume:focus-within { outline: 2px solid #60a5fa; }
/* The room's name needs the line more. */
@container room-strip (max-width: 24rem) { .room-volume__word { display: none; } }
/* As the mute button in RoomStrip.vue: seen small, and still easy to hit. */
@media (orientation: landscape) and (max-height: 500px) {
  .room-volume { @apply px-2.5; min-height: 1.75rem; }
  .room-volume svg { @apply h-4 w-4; }
  .room-volume select { inset-block: calc((1.75rem - 44px) / 2); height: 44px; }
}
</style>

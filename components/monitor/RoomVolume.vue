<script setup lang="ts">
import { computed } from 'vue'
import { LISTEN_BOOST_LABELS, LISTEN_BOOSTS, roomBoost, setRoomBoost, type ListenBoost } from '../../utils/listenBoost'

// In a room's line, beside its mute button: how loud this room is heard on this
// device. The phone's own list opens over it, so VoiceOver and large text are
// the phone's too. Its viewer follows by itself (useMonitorViewer.ts).
const props = defineProps<{ room: string; name: string }>()
const volume = computed(() => roomBoost(props.room))
const choose = (event: Event): void => setRoomBoost(props.room, (event.target as HTMLSelectElement).value as ListenBoost)
</script>

<template>
  <label class="room-volume" data-testid="room-volume">
    <span class="room-volume__word" aria-hidden="true">Volume</span>
    <span class="room-volume__set" aria-hidden="true">{{ LISTEN_BOOST_LABELS[volume] }}</span>
    <select :aria-label="`Volume of ${name}`" :value="volume" @change="choose">
      <option v-for="boost in LISTEN_BOOSTS" :key="boost" :value="boost">{{ LISTEN_BOOST_LABELS[boost] }}</option>
    </select>
  </label>
</template>

<style scoped>
/* As wide as its widest setting, so that nothing beside it moves with a choice. */
.room-volume { @apply relative flex min-h-[2.75rem] shrink-0 flex-col items-center justify-center rounded-full bg-white/15 px-3 text-xs leading-tight; min-width: 4.5rem; touch-action: manipulation; }
.room-volume__word { @apply text-white/75; font-size: .6875rem; }
.room-volume__set { @apply font-semibold; }
.room-volume select { @apply absolute inset-0 h-full w-full cursor-pointer text-gray-900 opacity-0; font-size: 16px; }
.room-volume:focus-within { outline: 2px solid #60a5fa; }
/* As the mute button in RoomStrip.vue: seen small, and still easy to hit. */
@media (orientation: landscape) and (max-height: 500px) {
  .room-volume { @apply flex-row gap-1.5 px-2.5; min-height: 1.75rem; min-width: 7rem; }
  .room-volume__word { font-size: .75rem; }
  .room-volume select { inset-block: calc((1.75rem - 44px) / 2); height: 44px; }
  /* The room's name needs the line more. */
  @container room-strip (max-width: 24rem) { .room-volume { min-width: 0; } .room-volume__set { display: none; } }
}
</style>

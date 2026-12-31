<script setup lang="ts">
import { computed, ref } from 'vue'
import { LISTEN_BOOST_LABELS, LISTEN_BOOSTS, roomBoost, setRoomBoost } from '../../utils/listenBoost'
import WatchSheet from './WatchSheet.vue'

// In a room's line, beside its mute button: how loud this room is heard on this
// device. The sheet stays open, so that a parent can listen and choose again. Its
// viewer follows by itself (useMonitorViewer.ts).
const props = defineProps<{ room: string; name: string }>()
const volume = computed(() => roomBoost(props.room))
const open = ref(false)
</script>

<template>
  <button class="room-volume" aria-haspopup="dialog" :aria-label="`Volume of ${name}: ${LISTEN_BOOST_LABELS[volume]}`" @click="open = true">
    <span class="room-volume__word">Volume</span>
    <span class="room-volume__set">{{ LISTEN_BOOST_LABELS[volume] }}</span>
  </button>
  <WatchSheet v-if="open" :title="`Volume of ${name}`" @close="open = false">
    <button v-for="boost in LISTEN_BOOSTS" :key="boost" class="room-volume__choice" :aria-pressed="boost === volume" @click="setRoomBoost(room, boost)">
      <span>{{ LISTEN_BOOST_LABELS[boost] }}</span> <span v-if="boost === volume" aria-hidden="true">✓</span>
    </button>
    <p class="room-volume__note">Only this room, on this device. To hear nothing of it, use Mute.</p>
  </WatchSheet>
</template>

<style scoped>
/* As wide as its widest setting, so that nothing beside it moves with a choice. */
.room-volume { @apply relative flex min-h-[2.75rem] shrink-0 flex-col items-center justify-center rounded-full bg-white/15 px-3 text-xs leading-tight; min-width: 4.5rem; touch-action: manipulation; }
.room-volume__word { @apply text-white/75; font-size: .6875rem; }
.room-volume__set { @apply font-semibold; }
.room-volume__choice { @apply flex min-h-[2.75rem] w-full shrink-0 items-center justify-between gap-3 rounded-xl bg-white/10 px-4 py-1.5 text-left; touch-action: manipulation; }
.room-volume__choice[aria-pressed=true] { @apply bg-white font-semibold text-gray-900; }
.room-volume__note { @apply px-1 text-xs text-white/65; }
/* As the mute button in RoomStrip.vue: seen small, and still easy to hit. */
@media (orientation: landscape) and (max-height: 500px) {
  .room-volume { @apply flex-row gap-1.5 px-2.5; min-height: 1.75rem; min-width: 7rem; }
  .room-volume::after { content: ''; @apply absolute inset-x-0; inset-block: calc((1.75rem - 44px) / 2); }
  .room-volume__word { font-size: .75rem; }
  /* The room's name needs the line more. */
  @container room-strip (max-width: 24rem) { .room-volume { min-width: 0; } .room-volume__set { display: none; } }
}
</style>

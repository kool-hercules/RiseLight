<script setup lang="ts">
import { ref } from 'vue'
import { useWatchPlaces } from '../../composables/useWatchPlaces'
import { canOpenPictureWindow } from '../../utils/pictureWindow'

// Under •••: a room's picture in a small window over other apps (utils/pictureWindow.ts).
defineProps<{ backgroundSound: boolean }>()
const emit = defineEmits<{ opened: [] }>()
const offered = canOpenPictureWindow()
const { windows } = useWatchPlaces()
const failed = ref(false)
const open = async (show: () => Promise<boolean>): Promise<void> => {
  failed.value = !await show()
  if (!failed.value) emit('opened')
}
</script>

<template>
  <template v-if="offered && windows.size">
    <button v-for="[id, room] in windows" :key="id" class="more__row" :disabled="!backgroundSound || !room.ready" @click="open(room.open)"><span>{{ room.name }} in a small window</span></button>
    <p class="more__note" role="status">{{ failed ? 'The window didn’t open. Try again.' : !backgroundSound ? 'Turn on Background sound first, or you would see the room without hearing it.' : `Stays over other apps${windows.size > 1 ? ', one room at a time. You still hear the rooms you listen to' : ''}. It closes when the phone is locked, when the picture stops, or after an hour. The sound goes on. Night view and zoom don’t show in it.` }}</p>
  </template>
</template>

<style scoped>
/* As the rows around it, in pages/monitor.vue. */
.more__row { @apply flex min-h-[2.75rem] w-full shrink-0 items-center justify-between gap-3 rounded-xl bg-white/10 px-4 py-1.5 text-left; }
.more__row:disabled { @apply opacity-50; }
.more__note { @apply px-1 text-xs text-white/65; }
</style>

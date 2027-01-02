<script setup lang="ts">
import { nextTick, onUpdated, ref } from 'vue'
import type { Staleness } from '../../utils/nurseryStatus'
import { NOTICE_CHOICES, noticeLine, type PhoneToTell, type RoomToTellOf } from '../../utils/roomNotice/noticeSetting'
import type { NoticeChoice } from '../../utils/roomNotice/noticeSign'

// Which rooms this phone wants alerts from while no phone watches them. The inside
// of a WatchSheet. Only shows and asks: whoever uses it saves the choice.
const props = defineProps<{
  rooms: readonly RoomToTellOf[]
  /** Whether alerts get to this phone. */
  phone: PhoneToTell
  /** What is known of the iPads may be over. */
  /** 'old': it was fine, and nobody has asked since. */
  stale?: Staleness | 'old'
  /** An iPad shows no alerts although they were chosen a while ago. */
  stuck?: boolean
}>()
/** `allow`: iOS asks only once. After a no, this has to lead to the Settings app instead. */
const emit = defineEmits<{ choose: [roomId: string, choice: NoticeChoice]; allow: []; again: [] }>()

// A tapped button is on at once, for the browser and VoiceOver, whatever becomes
// of the choice. Vue only sets it again when the choice itself changes.
const list = ref<HTMLElement | null>(null)
const showChosen = (): void => {
  for (const input of list.value?.querySelectorAll('input') ?? []) {
    input.checked = props.rooms.some(room => input.name === `notices-${room.id}` && input.value === room.choice)
  }
}
onUpdated(showChosen)
const choose = (room: RoomToTellOf, choice: NoticeChoice): void => {
  // Also while another is being saved: the last tap counts, and above all Off.
  emit('choose', room.id, choice)
  void nextTick(showChosen)
}
</script>

<template>
  <div ref="list" class="room-notices" data-testid="room-notices">
    <p>Get an alert when there’s sound or motion in a room and no phone is watching it.</p>
    <div v-if="phone === 'blocked'" class="room-notices__blocked" role="alert">
      <p>This phone doesn’t show RiseLight’s notifications yet.</p>
      <button @click="emit('allow')">Allow notifications</button>
    </div>
    <fieldset v-for="room in rooms" :key="room.id" class="room-notices__room">
      <legend>{{ room.displayName }}</legend>
      <div class="room-notices__choices">
        <label v-for="{ value, label } in NOTICE_CHOICES" :key="value" :class="{ 'is-chosen': room.choice === value }">
          <input type="radio" :name="`notices-${room.id}`" :value="value" :checked="room.choice === value" @change="choose(room, value)">
          {{ label }}
        </label>
      </div>
      <p v-for="line in [noticeLine(room, phone, stale)]" :key="room.id" role="status" :class="`room-notices__line room-notices__line--${line?.tone ?? 'plain'}`">{{ line?.text }}</p>
    </fieldset>
    <button v-if="stale === 'old' || stale === true || phone === 'unknown' || stuck" class="room-notices__again" @click="emit('again')">Check again</button>
    <p><strong>No alert doesn’t mean all is well.</strong> This is a help, not a safety device. It can miss things.</p>
    <p class="room-notices__more">Sleep or another Focus can hide alerts. Motion needs some light in the room. While alerts are on, the iPad shows a sign.</p>
  </div>
</template>

<style scoped>
.room-notices { @apply flex flex-col gap-3; container-type: inline-size; }
.room-notices__room legend { @apply mb-1 font-semibold; overflow-wrap: anywhere; }
.room-notices__choices { @apply flex gap-1 rounded-2xl bg-white/10 p-1; }
.room-notices__choices label { @apply relative flex min-h-[2.75rem] items-center justify-center rounded-xl px-2 text-center leading-tight; flex: 1 1 auto; touch-action: manipulation; }
.room-notices__choices label.is-chosen { @apply bg-blue-600 font-semibold; }
.room-notices__choices label:focus-within { outline: 2px solid #93c5fd; outline-offset: 1px; }
/* The whole label is the button; the dot itself isn't shown. */
.room-notices__choices input { @apply absolute inset-0 m-0 h-full w-full opacity-0; }
/* Large letters on a small phone: under each other, whichever is chosen, so that none moves under a finger. */
@container (max-width: 17.5rem) { .room-notices__choices { @apply flex-col; } }
.room-notices__line { @apply mt-1.5 min-h-[1.25rem] text-white/75; }
.room-notices__line--on { @apply text-green-200; }
.room-notices__line--problem { @apply text-amber-300; }
.room-notices__blocked { @apply flex flex-col items-center gap-1.5 rounded-xl bg-amber-400 px-3 py-2 text-center text-gray-900; }
.room-notices__blocked button { @apply min-h-[2.75rem] w-full rounded-full bg-gray-900 px-4 font-semibold text-white; touch-action: manipulation; }
.room-notices__again { @apply min-h-[2.75rem] w-full shrink-0 rounded-xl bg-white/10 px-4 font-semibold; touch-action: manipulation; }
.room-notices__more { @apply text-white/75; }
</style>

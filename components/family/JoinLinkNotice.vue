<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useFamilyRooms } from '../../composables/useFamilyRooms'
import { useMonitorCredential } from '../../composables/useMonitorCredential'
import { useSettings } from '../../composables/useSettings'
import { useStartPage } from '../../composables/useStartPage'
import { addNurseryWanted, joinLinkNotice, takeOfferedJoinInvite } from '../../utils/joinInvite'
import NurseryToWatch from './NurseryToWatch.vue'

// Over whatever is running (the light, the nursery's camera, a live view),
// which carries on underneath. On a nursery device it goes away by itself, as
// nobody may be awake in front of it. On a phone somebody has just tapped the
// link, so it waits for them.

const { credential } = useMonitorCredential()
const isNursery = computed(() => credential.value?.role === 'monitor')
// An old phone may be a real nursery's camera, so it only offers to change.
const isPhone = useStartPage().isPhoneHere()
// Settings can't always be read at once. Until then, as if it were locked.
const isLocked = computed(() => useSettings().settingsUnread.value || useSettings().settings.value.childLock)
/** Being changed: no nursery any more, and nothing else to say yet. */
const changing = ref(false)
const rooms = useFamilyRooms()
const router = useRouter()

const SHOWN_MS = 15_000
/** On a phone, for somebody to read it and answer. */
const OFFERED_MS = 2 * 60_000
let timer: ReturnType<typeof setTimeout> | null = null

const dismiss = (): void => {
  if (timer) clearTimeout(timer)
  timer = null
  joinLinkNotice.value = false
}
const stay = (): void => {
  if (timer) clearTimeout(timer)
  timer = joinLinkNotice.value && isNursery.value ? setTimeout(dismiss, isPhone ? OFFERED_MS : SHOWN_MS) : null
}
const step = (now: boolean): void => {
  changing.value = now
  stay()
}
/** The invitation isn't wanted here. */
const keep = (): void => {
  takeOfferedJoinInvite()
  dismiss()
}
watch(joinLinkNotice, shown => {
  changing.value = false
  stay()
  if (shown && !isNursery.value) void rooms.load()
}, { immediate: true })
onBeforeUnmount(dismiss)
const addNursery = (): void => {
  dismiss()
  addNurseryWanted.value = true
  if (router.currentRoute.value.path.replace(/\/$/, '') !== '/monitor') void router.push('/monitor/')
}
</script>

<template>
  <div v-if="joinLinkNotice && isPhone && (isNursery || changing)" class="join-link-notice flex flex-col" :role="isLocked ? 'status' : undefined">
    <template v-if="isLocked">
      <p class="font-medium text-white">This phone is set up as a nursery camera</p>
      <p class="mt-1">The invitation hasn’t been used. To watch from this phone instead, hold the top-right corner for 2 seconds. Then open Settings, <b>Devices</b>.</p>
      <button class="join-link-notice__ok w-full mt-1" @click.stop="dismiss">OK</button>
    </template>
    <template v-else>
      <NurseryToWatch closable @step="step" @keep="keep">
        <p class="font-medium text-white">This phone is set up as a nursery camera</p>
        <p>The invitation hasn’t been used. Use this phone to watch instead?</p>
      </NurseryToWatch>
    </template>
  </div>
  <div v-else-if="joinLinkNotice && isNursery" class="join-link-notice flex items-center gap-3" role="status">
    <p>This device is already in a family, so the invitation wasn’t used. Open it on the phone you want to add.</p>
    <button class="join-link-notice__ok" @click.stop="dismiss">OK</button>
  </div>
  <div v-else-if="joinLinkNotice === 'checking' || joinLinkNotice === 'unchecked'" class="join-link-notice flex flex-col" role="status">
    <p class="font-medium text-white">{{ joinLinkNotice === 'checking' ? 'Checking this phone’s access…' : 'Couldn’t check this phone’s access' }}</p>
    <p class="mt-1">{{ joinLinkNotice === 'checking' ? 'This takes a few seconds.' : 'The invitation hasn’t been used. Check your connection, then open it again.' }}</p>
    <button class="join-link-notice__ok w-full mt-1" @click.stop="dismiss">{{ joinLinkNotice === 'checking' ? 'Not now' : 'OK' }}</button>
  </div>
  <div v-else-if="joinLinkNotice" class="join-link-notice flex flex-col" role="status">
    <div class="join-link-notice__text" tabindex="0">
    <p class="font-medium text-white">You’re already in a family</p>
    <p class="mt-1 break-words">The invitation hasn’t been used. To use it, this phone would have to leave your family, and would {{ rooms.lost.value }}.</p>
    <p class="mt-2">If it’s for another room of yours, {{ rooms.canAdd.value ? 'add that room’s iPad to your family instead.' : 'ask your family’s owner or an admin to add that room’s iPad instead.' }}</p>
    </div>
    <button v-if="rooms.canAdd.value" class="join-link-notice__add" @click.stop="addNursery">Add the iPad to my family instead</button>
    <button class="join-link-notice__ok w-full mt-1" @click.stop="dismiss">{{ rooms.canAdd.value ? 'Not now' : 'OK' }}</button>
  </div>
</template>

<style scoped>
.join-link-notice {
  @apply fixed left-4 right-4 mx-auto max-w-sm rounded-2xl bg-[#111827] text-sm text-gray-200 p-4 shadow-2xl;
  z-index: 60;
  top: calc(max(1rem, env(safe-area-inset-top)) + 3.5rem);
}
/* Many long room names scroll; the buttons under them always stay on screen. */
.join-link-notice { max-height: calc(100% - 3.5rem - max(1rem, env(safe-area-inset-top)) - max(1rem, env(safe-area-inset-bottom))); }
.join-link-notice__text { @apply min-h-0 overflow-y-auto; }
.join-link-notice__add { @apply w-full shrink-0 rounded-full bg-blue-600 hover:bg-blue-500 text-white mt-3; min-height: 48px; }
.join-link-notice__ok { @apply text-blue-300 px-2 shrink-0; min-height: 44px; }
</style>

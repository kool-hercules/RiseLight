<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useNoticeSettings } from '../../composables/useNoticeSettings'
import { useNurseries } from '../../composables/useNurseries'
import type { DeviceCredential } from '../../types/monitor'
import type { RoomToTellOf } from '../../utils/roomNotice/noticeSetting'
import type { NoticeChoice } from '../../utils/roomNotice/noticeSign'
import RoomNotices from './RoomNotices.vue'

// Alerts from rooms nobody watches, in their sheet: what this phone chose, and what
// each iPad says of it. Loads both when it opens and when this phone comes back to it.
// It has no timer: each look may wake the database.

const props = defineProps<{ credential: DeviceCredential | null }>()
const credential = (): DeviceCredential | null => props.credential
const { settings, failed, phone, saves, tapped, choices, isStarting, isJustChosen, load, choose, sendAgain, allow } = useNoticeSettings(credential)
const nurseries = useNurseries()
const looking = ref(0)
const lookFailed = ref(false)
const lookAtIPads = async (): Promise<void> => {
  looking.value++
  lookFailed.value = await nurseries.refresh(credential()).then(() => false, () => true)
  looking.value--
}
/** Nobody may have asked since it opened, which is not the same as no answer. */
const stale = computed(() => !nurseries.stale.value ? false : looking.value ? 'checking' : lookFailed.value ? true : nurseries.stale.value === true ? 'old' : 'checking')

/** An iPad needs a moment to start, and only says so when it is asked. So twice after a choice, once after Off, and no more. */
const LOOK_AFTER_MS = [8_000, 25_000]
let looks: ReturnType<typeof setTimeout>[] = []
const stopLooking = (): void => { looks.forEach(clearTimeout); looks = [] }
const lookSoon = (times = LOOK_AFTER_MS.length): void => {
  stopLooking()
  looks = LOOK_AFTER_MS.slice(0, times).map(after => setTimeout(() => void lookAtIPads(), after))
}
// The iPads start only now that alerts can get here.
watch(phone, (now, before) => { if (now === 'ready' && before !== 'checking') lookSoon() })

const loadBoth = async (): Promise<void> => { await Promise.all([lookAtIPads(), load()]) }
/** By hand. An iPad that is on and still shows no alerts may have missed the choice, which is sent once more. */
const again = async (): Promise<void> => {
  await loadBoth()
  if (nurseries.stale.value || failed.value) return
  // Only that look says whether it helped.
  if (await sendAgain(rooms.value.filter(isSilent).map(({ id }) => id))) lookSoon(1)
}
const onVisible = (): void => { if (document.visibilityState === 'visible') void loadBoth() }
onMounted(() => {
  void loadBoth()
  // Back from the Settings app, perhaps with notifications allowed.
  document.addEventListener('visibilitychange', onVisible)
})
onBeforeUnmount(() => {
  stopLooking()
  document.removeEventListener('visibilitychange', onVisible)
})

const save = async (id: string, choice: NoticeChoice): Promise<void> => {
  if (await choose(id, choice)) lookSoon(choices.value.get(id) === 'off' ? 1 : undefined)
}

const rooms = computed<RoomToTellOf[]>(() => (nurseries.list.value?.nurseries ?? []).flatMap(room => {
  const choice = tapped.get(room.id) ?? choices.value.get(room.id)
  return choice ? [{ ...room, choice, save: saves.get(room.id) ?? null, starting: isStarting(room.id) }] : []
}))
/** Neither on nor in trouble: the iPad doesn't know that this phone wants alerts, or has given up asking. */
const isSilent = ({ choice, online, notices }: RoomToTellOf): boolean => choice !== 'off' && online === true &&
  (!notices || notices === 'stopped' || (typeof notices === 'object' && (notices.hears === null || (choice === 'sound and movement' && notices.sees === null))))
/** The list may be new all the time, as for more than one room, and that alone would offer no way to try again. */
const isStuck = computed(() => phone.value === 'ready' && rooms.value.some(room => isSilent(room) && !isJustChosen(room.id)))
</script>

<template>
  <div data-testid="notice-settings">
    <p v-if="settings?.offered === false" role="status">Alerts are off for your family right now.</p>
    <template v-else-if="failed && !settings">
      <p role="alert">Couldn’t load your alerts. Check your connection.</p>
      <button class="notice-settings__again" @click="again">Try again</button>
    </template>
    <p v-else-if="!settings || !nurseries.list.value" role="status">Loading…</p>
    <RoomNotices v-else :rooms="rooms" :phone="phone" :stale="stale" :stuck="isStuck" @choose="save" @allow="allow" @again="again" />
  </div>
</template>

<style scoped>
.notice-settings__again { @apply mt-3 min-h-[2.75rem] w-full rounded-xl bg-white/10 px-4 font-semibold; touch-action: manipulation; }
</style>

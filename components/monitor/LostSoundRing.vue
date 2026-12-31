<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useLostSoundRing } from '../../composables/useLostSoundRing'
import { useSoundLosses } from '../../composables/useSoundLosses'
import { useWatchPlaces } from '../../composables/useWatchPlaces'
import { LOCAL_NETWORK_OFF, MonitorAudio, type NotificationsHere } from '../../utils/nativeMonitorAudio'
import type { SoundLoss } from '../../utils/soundLosses'
import WatchSheet from './WatchSheet.vue'

// Whether this device rings for a lost sound, always in sight as one line: off
// unless someone turned it on here, and never on a nursery. The line opens the
// switch, what it does and when sound was lost. In the iPhone app only for builds
// that have the setting.
const props = defineProps<{
  /** iPhone app: it can notify, and does the ringing itself. */
  inApp?: boolean
  /** iPhone app: whether iOS shows its notifications. */
  notifications?: NotificationsHere
  /** iPhone app: iOS keeps it from the home Wi-Fi. */
  localNetworkOff?: boolean
  /** The browser doesn't ring for these yet: their sound hasn't come. */
  noRingFor?: string
  /** The browser lets no ring sound before a tap. */
  tapFirst?: boolean
  /** As `tapFirst`, but sound did play and was taken away. The page gets it back by itself if it can. */
  interrupted?: boolean
  /** This device plays nothing of a room, so the ring may not be heard either. */
  mayNotRing?: boolean
  /** iPhone app: it is listening to no room now. */
  listensToNone?: boolean
  rooms?: readonly { id: string; name: string }[]
}>()
const { lostSoundOpen: open } = useWatchPlaces()
onBeforeUnmount(() => { open.value = false })
/** iOS usually answers at once. */
const ANSWER_MS = 10_000
const LOOK_EVERY_MS = 5_000
const { ring: rings, quiet, kept, sample, news, dismissNews, setRing, recheck, alertsNobody } = useLostSoundRing()
const look = (): void => { void recheck().catch(() => undefined) }
look()
const timer = setInterval(look, LOOK_EVERY_MS)
onBeforeUnmount(() => clearInterval(timer))
const waitedLong = ref(false)
watch(() => props.notifications === 'waiting', (waiting, _, onCleanup) => {
  waitedLong.value = false
  if (!waiting) return
  const wait = setTimeout(() => { waitedLong.value = true }, ANSWER_MS)
  onCleanup(() => clearTimeout(wait))
}, { immediate: true })
const nothing = computed(() => {
  if (!props.inApp || !alertsNobody(props.notifications)) return null
  if (props.notifications !== 'waiting') return 'would'
  return waitedLong.value ? 'may' : null
})
// iOS's question, or its settings once that was answered. The app reports the outcome.
const allow = (): void => { void MonitorAudio.allowNotifications().catch(() => undefined) }
const line = computed(() => {
  // Nothing to ring for, which the page says above this.
  if (props.inApp && props.listensToNone) return rings.value ? 'Ring on' : 'Ring off'
  if (props.inApp) return rings.value ? 'Rings after 2 min without sound' : nothing.value ? 'Ring off' : 'Ring off. A Focus can hide the notification'
  if (rings.value && props.tapFirst && props.interrupted) return 'No ring while the sound is interrupted'
  if (rings.value && props.tapFirst) return 'No ring until you tap this page'
  if (rings.value && props.mayNotRing) return 'Rings after 2 min, but you may not hear it here'
  if (rings.value && props.noRingFor) return `No ring for ${props.noRingFor} until its sound comes`
  return rings.value ? 'Rings after 2 min, only while this page is open' : 'Ring off. No alert while the phone is locked'
})
const said = computed(() => {
  if (sample.value === 'played') return `Did you hear ${props.inApp ? 'the' : 'three'} beeps? If not, turn up the volume. The alarm ${props.inApp ? 'is just as loud' : 'gets louder'}.`
  if (sample.value === 'blocked') return 'The test beeps couldn’t play. Turn the ring off and on to try again.'
  return null
})
const about = computed(() => {
  if (!props.inApp) return 'The page turns red. It can’t notify you, and it can’t warn you while the phone is locked or another app is open.'
  // Its notification is a normal one, which a Focus holds back. Not where there is none.
  return nothing.value ? null : rings.value ? 'The app sends a notification, and then rings.' : 'The app sends a notification. Sleep or another Focus can hide it.'
})
const ownLine = ref<HTMLElement | null>(null)
const seeNews = (): void => {
  open.value = true
  dismissNews()
}

const all = useSoundLosses(() => props.inApp ? [] : props.rooms ?? [])
const lostTimes = computed(() => all.value.flatMap(room => room.losses).filter(entry => entry.kind === 'lost').length)
const exactly = (at: number): string => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
const tell = ({ kind, from, until }: SoundLoss): string => {
  if (kind === 'opened') return `${exactly(from)}: page opened`
  const time = `${exactly(from)} to ${until === null ? '?' : exactly(until)}`
  if (kind === 'unheard') return `${time}: nothing heard since the page was opened`
  if (kind === 'unchecked') return `${time}: not checked, the phone had stopped this page`
  return until === null ? `${time}: no sound` : `${time}: no sound for ${Math.round((until - from) / 1_000)} s`
}
</script>

<template>
  <div class="lost-ring" data-testid="lost-sound-ring">
    <p v-if="quiet === 'nursery'" class="lost-ring__line" role="status">No alarm rings here: this device is a nursery. Watch from another device.</p>
    <template v-else>
      <button v-if="news" class="lost-ring__line lost-ring__line--warning" data-testid="ring-news" @click="seeNews">
        <span>New: a lost sound no longer rings by itself</span><span aria-hidden="true">›</span>
      </button>
      <div v-if="nothing" class="lost-ring__nothing" role="alert" data-testid="alerts-nobody">
        <!-- No button: asked now, it would open iOS's question or Settings minutes later. -->
        <p v-if="nothing === 'may'"><strong>Nothing may alert you if the sound is lost.</strong> iOS hasn’t said yet whether notifications are allowed. To be sure, turn on the ring below.</p>
        <p v-else><strong>Nothing would alert you if the sound is lost.</strong> {{ notifications === 'off' ? 'Notifications are off or hidden on this device.' : 'Notifications aren’t allowed on this device yet.' }} Allow them, or turn on the ring below.</p>
        <button v-if="nothing === 'would'" @click="allow">Allow notifications</button>
      </div>
      <button v-if="rings && sample === 'blocked'" class="lost-ring__line lost-ring__line--warning" @click="open = true">
        <span>The ring’s test beeps couldn’t play</span><span aria-hidden="true">›</span>
      </button>
      <button ref="ownLine" class="lost-ring__line" data-testid="ring-line" aria-haspopup="dialog" @click="open = true">
        <span>{{ line }}<span v-if="lostTimes" class="lost-ring__times">Sound was lost {{ lostTimes === 1 ? 'once' : `${lostTimes} times` }} in the last 24 hours</span></span><span aria-hidden="true">›</span>
      </button>
      <WatchSheet v-if="open" title="If the sound is lost" :opener="ownLine" @close="open = false">
        <p v-if="about">{{ about }}</p>
        <button class="lost-ring__switch" role="switch" :aria-checked="rings" @click="setRing(!rings)">
          <span>Ring if the sound stays gone for 2 minutes</span> <strong>{{ rings ? 'On' : 'Off' }}</strong>
        </button>
        <p v-if="said" role="status" class="font-semibold">{{ said }}</p>
        <p v-if="!kept" role="alert" class="text-amber-300">This browser couldn’t save that, so it holds only until you close this page.</p>
        <p class="text-white/75">If you’ll be asleep, turn the ring on. {{ inApp ? 'It plays test beeps once.' : 'It plays three test beeps, and rings only while this page is open on your screen.' }}</p>
        <p v-if="localNetworkOff" class="text-white/75">{{ LOCAL_NETWORK_OFF }}</p>
        <section v-for="room in all" :key="room.id">
          <h3 class="lost-ring__heading">Last 24 hours in {{ room.name }}</h3>
          <ul class="lost-ring__losses"><li v-for="entry in room.losses" :key="`${entry.kind}${entry.from}`">{{ tell(entry) }}</li></ul>
        </section>
      </WatchSheet>
    </template>
  </div>
</template>

<style scoped>
/* Its lines stand among the others at the foot of the page. */
.lost-ring { display: contents; @apply text-xs text-white; }
.lost-ring__line { @apply flex min-h-[2.75rem] items-center justify-between gap-2 rounded-xl bg-white/10 px-3 py-1 text-left; flex: 1 1 15rem; touch-action: manipulation; }
.lost-ring__line--warning { @apply bg-amber-400 font-semibold text-gray-900; }
.lost-ring__times { @apply block text-amber-300; }
.lost-ring__nothing { @apply flex flex-col items-center gap-1.5 rounded-xl bg-amber-400 px-3 py-2 text-center text-gray-900; flex: 1 1 15rem; }
.lost-ring__nothing button { @apply min-h-[2.75rem] w-full rounded-full bg-gray-900 px-4 text-sm font-semibold text-white; touch-action: manipulation; }
.lost-ring__switch { @apply flex min-h-[3rem] w-full shrink-0 items-center justify-between gap-3 rounded-2xl bg-white/15 px-4 py-1.5 text-left; touch-action: manipulation; }
.lost-ring__switch[aria-checked='true'] { @apply bg-blue-600; }
.lost-ring__heading { @apply mt-2 font-semibold; overflow-wrap: anywhere; }
.lost-ring__losses { @apply mt-1 text-xs tabular-nums text-white/85; }
.lost-ring__losses li { @apply py-0.5; }
@media (orientation: landscape) and (max-height: 500px) { .lost-ring__line, .lost-ring__nothing { flex-basis: 8rem; } }
/* As in WatchNotices.vue. */
@media (max-width: 340px), (orientation: landscape) and (max-height: 360px) { .lost-ring__line, .lost-ring__nothing { font-size: min(.75rem, 14px); line-height: 1.25; } .lost-ring__line, .lost-ring__nothing button { min-height: 44px; } }
</style>

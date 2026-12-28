<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useLostSoundRing } from '../../composables/useLostSoundRing'
import { MonitorAudio, type NotificationsHere } from '../../utils/nativeMonitorAudio'

// Whether this device rings for a lost sound, always in sight: off unless
// someone turned it on here, and never on a nursery. In the iPhone app only for
// builds that have the setting.
const props = defineProps<{
  /** iPhone app: it can notify, and does the ringing itself. */
  inApp?: boolean
  /** iPhone app: whether iOS shows its notifications. */
  notifications?: NotificationsHere
}>()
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
const said = computed(() => {
  // Its notification is a normal one, which a Focus holds back. Not under the notice that says there is none.
  if (!rings.value && props.inApp) return nothing.value ? null : 'Sleep or another Focus can hide the notification. If you’ll be asleep, turn the ring on.'
  if (!rings.value) return 'This page can’t notify you if the sound is lost. If you’ll be asleep, turn the ring on.'
  if (sample.value === 'played' && props.inApp) return 'Did you hear the beeps? If not, turn up the volume. The alarm is just as loud.'
  if (sample.value === 'played') return 'Did you hear three beeps? If not, turn up the volume. The alarm gets louder.'
  if (sample.value === 'blocked') return 'The test beeps couldn’t play. Turn the ring off and on to try again.'
  return null
})
</script>

<template>
  <div class="lost-ring" data-testid="lost-sound-ring">
    <p v-if="quiet === 'nursery'" role="status">No alarm rings here: this device is a nursery. Watch from another device.</p>
    <template v-else>
      <p v-if="news" class="lost-ring__news" data-testid="ring-news">New: a lost sound no longer rings by itself. <button @click="dismissNews">OK</button></p>
      <div v-if="nothing" class="lost-ring__nothing" role="alert" data-testid="alerts-nobody">
        <!-- No button: asked now, it would open iOS's question or Settings minutes later. -->
        <p v-if="nothing === 'may'"><strong>Nothing may alert you if the sound is lost.</strong> iOS hasn’t said yet whether notifications are allowed. To be sure, turn on the ring below.</p>
        <p v-else><strong>Nothing would alert you if the sound is lost.</strong> {{ notifications === 'off' ? 'Notifications are off or hidden on this device.' : 'Notifications aren’t allowed on this device yet.' }} Allow them, or turn on the ring below.</p>
        <button v-if="nothing === 'would'" @click="allow">Allow notifications</button>
      </div>
      <p v-if="said" role="status">{{ said }}</p>
      <button class="lost-ring__switch" role="switch" :aria-checked="rings" @click="setRing(!rings)">
        <span>Ring if the sound stays gone for 2 minutes</span> <strong>{{ rings ? 'On' : 'Off' }}</strong>
      </button>
      <p v-if="!kept" role="alert">This browser couldn’t save that, so it holds only until you close this page.</p>
    </template>
  </div>
</template>

<style scoped>
.lost-ring { @apply mx-auto flex w-full max-w-md flex-col items-center gap-1 rounded-xl bg-black/45 px-3 py-1.5 text-center text-xs text-white; }
.lost-ring__news { @apply text-amber-300; }
.lost-ring__news button { @apply min-h-[2.75rem] min-w-[2.75rem] font-semibold underline; touch-action: manipulation; }
.lost-ring__nothing { @apply flex w-full flex-col items-center gap-1.5 rounded-xl bg-amber-400 px-3 py-2 text-sm text-gray-900; }
.lost-ring__nothing button { @apply min-h-[2.75rem] w-full rounded-full bg-gray-900 px-4 font-semibold text-white; touch-action: manipulation; }
.lost-ring__switch { @apply flex min-h-[2.75rem] w-full items-center justify-between gap-3 rounded-2xl bg-white/15 px-4 py-1.5 text-left text-sm; touch-action: manipulation; }
.lost-ring__switch[aria-checked='true'] { @apply bg-blue-600; }
.lost-ring button:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
</style>

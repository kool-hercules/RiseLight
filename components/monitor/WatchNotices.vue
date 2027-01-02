<script setup lang="ts">
import { useLostSoundRing } from '../../composables/useLostSoundRing'
import { useNurseries } from '../../composables/useNurseries'
import { LOCAL_NETWORK_NEEDED, LOCAL_NETWORK_OFF, NOTIFICATIONS_OFF, type NotificationsHere } from '../../utils/nativeMonitorAudio'
import LostSoundRing from './LostSoundRing.vue'

// What a parent has to know before they rely on this page tonight, always in
// sight at its foot: a line each, and the rest a tap away.
defineProps<{
  /** The iPhone app: native sound and alarms. */
  inApp?: boolean
  /** Whether it rings can be chosen here. Older builds of the app always do. */
  ringSetting: boolean
  notifications?: NotificationsHere
  notificationsOff: boolean
  localNetworkOff: boolean
  /** The iPhone app goes on when it is left. */
  backgroundSound?: boolean
  /** iPhone app: rooms nothing is listening to, so it can't promise anything about them. */
  notListeningTo?: string
  /** iPhone app: that is every room on screen. */
  listensToNone?: boolean
  /** The browser won't keep the screen on. */
  screenMaySleep?: boolean
  /** The ring is on, and this browser has nothing to ring with. */
  unable?: boolean
  /** Rooms whose sound hasn't come yet: only a room that was here can be missed. */
  noRingFor?: string
  /** The browser lets nothing sound before a tap, a ring neither. */
  tapFirst?: boolean
  interrupted?: boolean
  mayNotRing?: boolean
  rooms: readonly { id: string; name: string }[]
}>()
const { alertsNobody } = useLostSoundRing()
const nurseries = useNurseries()
</script>

<template>
  <footer class="watch-notices">
    <p v-if="unable" class="watch-notices__warning" role="alert">No alarm: this browser can’t ring one. Update it, or use the RiseLight app.</p>
    <p v-if="screenMaySleep" class="watch-notices__warning watch-notices__sleepy" data-testid="screen-may-sleep" role="status">This screen may turn off, and the sound with it.</p>
    <p v-if="inApp && notListeningTo" class="watch-notices__warning" data-testid="not-listening" role="status">This phone isn’t listening to {{ notListeningTo }}, so nothing would alert you about it.</p>
    <p v-if="inApp && !backgroundSound && !listensToNone" class="watch-notices__warning" role="status">Background sound is off: this phone watches only while RiseLight is open.</p>
    <!-- The ring's own line says it then, and more. -->
    <p v-if="notificationsOff && !(ringSetting && alertsNobody(notifications))" class="watch-notices__warning" data-testid="notifications-off" role="status">{{ NOTIFICATIONS_OFF }}</p>
    <LostSoundRing v-if="ringSetting" :in-app="inApp" :notifications="notifications" :local-network-off="localNetworkOff" :background-sound="backgroundSound" :no-ring-for="noRingFor" :tap-first="tapFirst" :interrupted="interrupted" :may-not-ring="mayNotRing" :listens-to-none="listensToNone" :rooms="rooms" />
    <p v-else-if="inApp && backgroundSound && !notListeningTo" class="watch-notices__line">Keeps playing, with its alarm, when you leave the app or lock your phone.</p>
    <p v-if="localNetworkOff && !ringSetting" class="watch-notices__line">{{ nurseries.list.value?.homeOnly ? LOCAL_NETWORK_NEEDED : LOCAL_NETWORK_OFF }}</p>
  </footer>
</template>

<style scoped>
/* In sight wherever the rest is scrolled to. */
.watch-notices { @apply sticky bottom-0 z-[5] mt-auto flex w-full shrink-0 flex-wrap justify-center gap-1 bg-[#05070d] px-2 pt-1; padding-bottom: max(.25rem, env(safe-area-inset-bottom)); }
.watch-notices > p { @apply flex items-center justify-center rounded-xl px-3 py-1.5 text-center text-xs font-medium; flex: 1 1 15rem; }
.watch-notices__warning { @apply bg-amber-400 text-gray-900; }
.watch-notices__line { @apply bg-white/10 text-white/85; }
@media (orientation: landscape) and (max-height: 500px) { .watch-notices { @apply px-0; } .watch-notices > p { flex-basis: 8rem; } }
/* More room between them on an iPad. On a phone, upright or on its side, that height is the pictures'. */
@media (min-width: 600px) and (min-height: 600px) { .watch-notices { @apply gap-2 px-3 pt-2; padding-bottom: max(.5rem, env(safe-area-inset-bottom)); } }
/* The smallest phones, and all but the largest on their side: larger letters grow only as far as every line stays in sight. */
@media (max-width: 340px), (orientation: landscape) and (max-height: 380px) { .watch-notices > p { @apply py-1; font-size: min(.75rem, 14px); line-height: 1.25; } }
</style>

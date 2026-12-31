import { computed, ref, watch } from 'vue'
import type { NativeMonitorAudioStatus } from '../utils/nativeMonitorAudio'
import type { Microphone } from '../utils/soundEvidence'

/**
 * useRoomWatch for the iPhone app, where native audio does the checking, also
 * while this page is frozen behind a locked screen. This only passes on what it
 * reported about one room.
 */
export const useNativeRoomWatch = (room: { nativeStatus: Readonly<{ value: Readonly<NativeMonitorAudioStatus> | null }> }) => {
  const status = room.nativeStatus
  const arriving = computed(() => status.value?.heard === true)
  const everReceived = ref(false)
  // Not forgotten when native starts the room again.
  watch(() => status.value?.heardBefore === true, heard => { if (heard) everReceived.value = true }, { immediate: true, flush: 'sync' })
  return {
    arriving,
    microphone: computed((): Microphone => arriving.value ? 'live' : status.value?.microphoneSilent ? 'dead' : 'unknown'),
    /** The alarm is on, and since when the room has been missed. */
    lostSince: computed(() => status.value?.alerting ? new Date(status.value.lostSince ?? Date.now()) : null),
    /** The app rings by itself. */
    goneSince: ref<number | null>(null),
    everReceived,
    everReal: everReceived,
    silentHere: ref(false),
    // Only the browser tells of short gaps, for a room on the home Wi-Fi.
    quietFor: ref<number | null>(null),
    wasQuietFor: ref<number | null>(null)
  }
}

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useFirstVisit } from '../composables/useFirstVisit'
import { useKeepAwake } from '../composables/useKeepAwake'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { useOnboarding } from '../composables/useOnboarding'
import { useStartPage } from '../composables/useStartPage'
import { useWakeLock } from '../composables/useWakeLock'
import { LEFT_ALONE_MS, LINKING_ALONE_MS } from '../utils/startPage'

// An iPad that lost its storage at night doesn't know it is a nursery's, and the
// app asks. Nobody is there to answer, so it goes to the light by itself. Somebody
// who has begun to link it gets much longer, and may put it down meanwhile.

const router = useRouter()
const { credential } = useMonitorCredential()
const { unknownDevice, isPhoneHere } = useStartPage()
const path = computed(() => router.currentRoute.value.path.replace(/\/+$/, '') || '/')

/** Somebody came to the link screen by a tap, or tapped on it. */
const begun = ref(false)
watch(router.currentRoute, (now, before) => { begun.value = before.matched.length > 0 && (begun.value || now.path !== before.path) }, { flush: 'sync' })

const asking = computed(() => path.value === '/start')
const waiting = computed(() => credential.value === null && (asking.value || (
  path.value === '/link' && (unknownDevice.value || !isPhoneHere()))))

// The light keeps the screen on; until it is there, this has to.
useWakeLock(waiting)
useKeepAwake(waiting)

let timer: ReturnType<typeof setTimeout> | null = null
const arm = (): void => {
  if (timer) clearTimeout(timer)
  timer = waiting.value ? setTimeout(() => {
    // Still fetching the code in another tab or app: the time starts when they are back.
    if (begun.value && document.hidden) return
    // Locked from the start, like any light left alone.
    useOnboarding().completeOnboarding()
    // And dark by day: it may be a nursery that lost everything.
    useFirstVisit().end()
    void router.replace('/')
  }, begun.value ? LINKING_ALONE_MS : LEFT_ALONE_MS) : null
}
watch([waiting, begun], arm, { immediate: true })

const touched = (): void => {
  // A child's taps beside the question answer nothing.
  if (!asking.value) {
    begun.value = true
    // A phone in somebody's hand is no nursery's.
    unknownDevice.value = false
  }
  arm()
}
const shown = (): void => { if (begun.value && !document.hidden) arm() }
onMounted(() => {
  document.addEventListener('pointerdown', touched, true)
  document.addEventListener('keydown', touched, true)
  document.addEventListener('visibilitychange', shown)
})
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
  document.removeEventListener('pointerdown', touched, true)
  document.removeEventListener('keydown', touched, true)
  document.removeEventListener('visibilitychange', shown)
})
</script>

<template>
  <span hidden />
</template>

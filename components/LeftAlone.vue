<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useKeepAwake } from '../composables/useKeepAwake'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { useOnboarding } from '../composables/useOnboarding'
import { useStartPage } from '../composables/useStartPage'
import { useWakeLock } from '../composables/useWakeLock'
import { LEFT_ALONE_MS } from '../utils/startPage'

// An iPad that lost its storage at night doesn't know it is a nursery's, and
// asks. Nobody is there to answer, so it goes to the light by itself.

const router = useRouter()
const { credential } = useMonitorCredential()
const { unknownDevice, isPhoneHere } = useStartPage()
const path = computed(() => router.currentRoute.value.path.replace(/\/+$/, '') || '/')

/** Somebody is at one of the later screens, and may need longer than this. */
const attended = ref(false)
watch(path, () => { attended.value = false }, { flush: 'sync' })

const asking = computed(() => path.value === '/start')
const waiting = computed(() => credential.value === null && (asking.value || (!attended.value && (
  (path.value === '/link' && !isPhoneHere()) || (path.value === '/monitor' && unknownDevice.value)))))

// The light keeps the screen on; until it is there, this has to.
useWakeLock(waiting)
useKeepAwake(waiting)

let timer: ReturnType<typeof setTimeout> | null = null
const arm = (): void => {
  if (timer) clearTimeout(timer)
  timer = waiting.value ? setTimeout(() => {
    // Locked from the start, like any light left alone.
    useOnboarding().completeOnboarding()
    void router.replace('/')
  }, LEFT_ALONE_MS) : null
}
watch(waiting, arm, { immediate: true })

const touched = (): void => {
  // A child's taps beside the question answer nothing.
  if (asking.value) arm()
  else attended.value = true
}
onMounted(() => {
  document.addEventListener('pointerdown', touched, true)
  document.addEventListener('keydown', touched, true)
})
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
  document.removeEventListener('pointerdown', touched, true)
  document.removeEventListener('keydown', touched, true)
})
</script>

<template>
  <span hidden />
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import { useNurseries } from '../../composables/useNurseries'
import type { DeviceCredential } from '../../types/monitor'
import NoPhoneWorks from './NoPhoneWorks.vue'

// The server refused this phone: it was removed from its family. Nothing stored
// here is given up until one of these is tapped, and the server refuses it again.
const props = defineProps<{
  credential: Readonly<DeviceCredential> | null
  /** Gives the link up and goes to `next`. */
  leave: (next: string) => unknown
}>()
/** The link is good after all. */
const emit = defineEmits<{ allowed: [] }>()
const { checkAccess } = useNurseries()
const inApp = Capacitor.isNativePlatform()
const noPhone = ref(false)
const busy = ref(false)
const problem = ref<string | null>(null)

/** Two answers, 5 seconds apart, over a very slow connection. The check itself runs on: another tap waits for the same one. */
const CHECK_MS = 45_000
const LEAVE_MS = 15_000
let disposed = false
let timer: ReturnType<typeof setTimeout> | null = null
onBeforeUnmount(() => {
  disposed = true
  if (timer) clearTimeout(timer)
})
/** Null: no answer in time. */
const inTime = async <T>(work: Promise<T>, ms: number): Promise<T | null> => {
  const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms) })
  try {
    return await Promise.race([work, late])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const go = async (next: string): Promise<void> => {
  if (busy.value) return
  busy.value = true
  problem.value = null
  const access = props.credential ? await inTime(checkAccess(props.credential as DeviceCredential, { afresh: true }), CHECK_MS) : 'refused'
  if (disposed) return
  if (access === 'allowed') emit('allowed')
  else if (access !== 'refused') problem.value = 'Couldn’t check this phone’s link, so nothing has changed. Check your connection and try again.'
  else if (await inTime(Promise.resolve(props.leave(next)).then(() => true), LEAVE_MS) === null) {
    problem.value = inApp ? 'RiseLight isn’t answering. Close the app fully, then open it again.' : 'RiseLight isn’t answering. Reload this page.'
  }
  busy.value = false
}
</script>

<template>
  <div class="signed-out" data-testid="signed-out">
    <div role="alert">
      <p class="text-xl font-semibold">This phone was signed out</p>
      <p class="mt-1 text-sm">Its access to your family ended, so it can’t watch or add an iPad.</p>
    </div>
    <p v-if="busy" class="signed-out__busy" role="status">Checking this phone’s link… This can take a minute on a slow connection.</p>
    <template v-else-if="!noPhone">
      <p class="text-sm">On a phone that still shows your rooms, tap <b>•••</b>, <b>People and invitations</b>, <b>Add another phone of mine</b>.</p>
      <p v-if="inApp" class="text-sm">This app has its own link. One made in a browser on this phone doesn’t count here.</p>
      <button class="signed-out__main" @click="go('/link/')">Link this phone again</button>
      <button class="signed-out__other" @click="noPhone = true">None of my phones work</button>
    </template>
    <NoPhoneWorks v-else @go="go" @back="noPhone = false" />
    <p v-if="problem" class="text-sm text-red-300" role="alert">{{ problem }}</p>
  </div>
</template>

<style scoped>
.signed-out { @apply mx-auto flex w-full max-w-sm flex-col gap-2; }
.signed-out__main { @apply w-full rounded-full bg-blue-600 px-4 text-sm font-medium text-white; min-height: 48px; }
.signed-out__other { @apply w-full text-sm text-blue-300; min-height: 44px; }
.signed-out__busy { @apply flex items-center justify-center text-sm; min-height: 48px; }
</style>

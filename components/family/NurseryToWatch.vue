<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue'
import { useNurseryIdentity } from '../../composables/useNurseryIdentity'
import { OtherTabError, useNurseryToWatch, type NurseryWatchers } from '../../composables/useNurseryToWatch'
import { AlreadyInFamilyError } from '../../utils/alreadyInFamily'
import { joinLinkNotice, offeredJoinInvite } from '../../utils/joinInvite'

// The way out for a phone that was set up as a nursery. Phones only: an iPad
// may stand in a child's room. It takes two taps with a question in between,
// and changes nothing before the second one.

/** `closable`: over the light, where it can be put away. */
defineProps<{ closable?: boolean }>()
/** `step`: true while the change is made. Keep this on screen then: it is no nursery any more before it is done. */
const emit = defineEmits<{ keep: []; step: [changing: boolean] }>()
const router = useRouter()
const { name } = useNurseryIdentity()
const { watchers, stopBeingNursery } = useNurseryToWatch()

const step = ref<'offer' | 'checking' | 'sure' | 'stopping'>('offer')
const found = ref<NurseryWatchers | null>(null)
const problem = ref<string | null>(null)
const title = ref<HTMLElement | null>(null)
let disposed = false
onBeforeUnmount(() => { disposed = true })

const show = async (next: typeof step.value): Promise<void> => {
  step.value = next
  emit('step', next === 'stopping')
  await nextTick()
  title.value?.focus({ preventScroll: true })
}

const otherTab = (cause: OtherTabError): string => cause.known
  ? 'RiseLight is open in another tab of this browser. Close it there first. Nothing has changed.'
  : 'This browser can’t tell whether RiseLight is open in another tab, so nothing has changed. Update this phone, or use the app.'

const ask = async (): Promise<void> => {
  if (step.value !== 'offer') return
  problem.value = null
  void show('checking')
  let other: string | null = null
  found.value = await watchers().catch(cause => {
    if (cause instanceof OtherTabError) other = otherTab(cause)
    return null
  })
  if (disposed) return
  if (!found.value) problem.value = other ?? 'Couldn’t reach RiseLight, so nothing has changed. Check your connection and try again.'
  void show(found.value ? 'sure' : 'offer')
}

const stop = async (): Promise<void> => {
  if (step.value !== 'sure' || !found.value) return
  void show('stopping')
  try {
    await stopBeingNursery(found.value.deviceId)
  } catch (cause) {
    if (disposed) return
    problem.value = cause instanceof OtherTabError ? otherTab(cause) : cause instanceof AlreadyInFamilyError
      ? 'This phone was set up again in another tab, so nothing has changed. Reload this page.'
      : 'Couldn’t remove the old setup, so nothing has changed. Try again.'
    void show('offer')
    return
  }
  joinLinkNotice.value = false
  // The invitation that was opened here goes on where it was.
  void router.push(offeredJoinInvite.value ? '/join/' : '/link/')
}

const keep = (): void => {
  problem.value = null
  step.value = 'offer'
  emit('keep')
}
</script>

<template>
  <div class="to-watch" data-testid="nursery-to-watch">
    <template v-if="step === 'offer'">
      <slot />
      <p v-if="problem" class="text-red-300" role="alert">{{ problem }}</p>
      <button class="to-watch__main" @click.stop="ask">Use it to watch instead</button>
      <button v-if="closable" class="to-watch__link" @click.stop="keep">Not now</button>
    </template>
    <p v-else-if="step === 'checking'" ref="title" tabindex="-1" class="outline-none" role="status">Checking who watches this phone…</p>
    <template v-else>
      <p ref="title" tabindex="-1" class="to-watch__title">Stop using this phone as a nursery?</p>
      <p>Nobody will see or hear {{ name ?? 'its room' }} through this phone any more. To use it there again, you’d have to set it up anew. The night light keeps its settings.</p>
      <p v-if="found?.phones.length" class="to-watch__warning">
        Can watch it: {{ found.phones.join(', ') }}. The room stays in the list there, as off.
      </p>
      <p v-else>No other phone can watch it.</p>
      <button class="to-watch__main" :disabled="step === 'stopping'" @click.stop="keep">Keep it as a nursery</button>
      <button class="to-watch__stop" :disabled="step === 'stopping'" @click.stop="stop">{{ step === 'stopping' ? 'Changing…' : 'Stop, and watch from this phone' }}</button>
    </template>
  </div>
</template>

<style scoped>
.to-watch { @apply flex min-h-0 flex-col gap-2 overflow-y-auto text-sm text-gray-200; overflow-wrap: anywhere; }
.to-watch__title { @apply font-medium text-white outline-none; }
.to-watch__warning { @apply text-amber-300; }
.to-watch__main { @apply mt-1 w-full shrink-0 rounded-full bg-blue-600 px-4 text-white hover:bg-blue-500 disabled:opacity-60; min-height: 48px; }
.to-watch__link { @apply w-full shrink-0 text-blue-300; min-height: 44px; }
.to-watch__stop { @apply w-full shrink-0 text-red-300 disabled:opacity-60; min-height: 44px; }
</style>

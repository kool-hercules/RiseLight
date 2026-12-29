<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { asksAgain, hasSafariSteps } from '../utils/capturePermission'
import { captureNotice, checkNotice, type CaptureCheck } from '../utils/nurseryStatus'
import SafariAllowSteps from './SafariAllowSteps.vue'

// Why the camera and microphone may not start by themselves, and the one thing
// to do about it. In the parent controls and in Settings.

const props = defineProps<{
  /** They didn't open the last time, for another reason than permission. */
  failed?: boolean
  /** Nothing is known to be wrong, but it can't promise. */
  check?: CaptureCheck | null
  help?: string | null
}>()
const emit = defineEmits<{
  allow: []
  /** Look at the permission again, without asking for anything. */
  check: []
  /** The steps are on screen, or gone. */
  steps: [open: boolean]
}>()

const notice = computed(() => props.check ? checkNotice(props.check) : null)
const hasSteps = hasSafariSteps()
const asks = computed(() => props.check?.state === 'asks')
// Where Safari would ask they are the point. Otherwise they may be done already.
const opened = ref(false)
const showsSteps = computed(() => hasSteps && !props.failed && (asks.value || opened.value))
watch(showsSteps, open => emit('steps', open), { immediate: true })
onBeforeUnmount(() => emit('steps', false))

// Tapping Allow here is worth something only where the browser can remember it.
const canAllow = computed(() => !props.check || (props.check.who === 'This browser' && !asksAgain()))

const looked = ref(false)
const look = (): void => {
  looked.value = true
  emit('check')
}
watch(asks, () => { looked.value = false })
</script>

<template>
  <template v-if="notice">
    <p class="capture-notice__lead">{{ notice.lead }}</p>
    <p class="mt-2">{{ notice.detail }}</p>
  </template>
  <p v-else>{{ captureNotice(failed ?? false) }}</p>
  <button v-if="canAllow" class="control-button w-full mt-3" @click="emit('allow')">{{ failed ? 'Try' : 'Allow' }} camera and microphone</button>
  <p v-if="help && !failed" class="mt-3">{{ help }}</p>

  <template v-if="hasSteps && !failed">
    <p v-if="check?.state === 'checking'" class="mt-2">It passes only if Camera and Microphone are on Allow in Safari’s website settings.</p>
    <button v-if="!asks" class="capture-notice__toggle" :aria-expanded="opened" @click="opened = !opened">
      {{ opened ? 'Hide the steps' : 'How to stop Safari from asking' }}
    </button>
    <SafariAllowSteps v-if="showsSteps" class="mt-3" />
    <template v-if="asks">
      <button class="control-button w-full mt-3" @click="look">I set both to Allow</button>
      <p v-if="looked" class="mt-2" role="status">Safari doesn’t allow the {{ check?.wouldAsk.join(' and ') }} for good yet. Set both to Allow, then tap again.</p>
    </template>
  </template>
</template>

<style scoped>
.capture-notice__lead { font-weight: 600; }
.capture-notice__toggle { @apply block mx-auto mt-2 px-4 underline underline-offset-4; min-height: 44px; }
</style>

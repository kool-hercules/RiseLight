<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { NurserySetUp } from '../composables/useNurserySetUp'
import { asksAgain, hasSafariSteps, shouldUseHomeScreen } from '../utils/capturePermission'
import type { CaptureCheck } from '../utils/nurseryStatus'
import SafariAllowSteps from './SafariAllowSteps.vue'
import ScrollMore from './ScrollMore.vue'

// Sets this device up as a nursery, over its light: one thing at a time, with
// at most one main button. What happens is in useNurserySetUp.ts.

const props = defineProps<{
  setUp: NurserySetUp
  /** Only the camera is blocked, or failed: the microphone goes on. */
  cameraOnly?: boolean
  /** It didn't open for another reason than permission. */
  failed?: boolean
  /** The browser is waiting for somebody to answer. */
  asking?: boolean
  captureHelp?: string | null
  captureCheck?: CaptureCheck | null
}>()
const emit = defineEmits<{ 'check-capture': [] }>()

const { step, qr, claim, first, deciding, error, note, offline, cancelledLate, camera, roomName, broken } = props.setUp
const inApp = Capacitor.isNativePlatform()
const overnight = asksAgain()
const inSafari = shouldUseHomeScreen() && !overnight
const steps = hasSafariSteps()

const what = computed(() => props.cameraOnly ? 'camera' : 'camera or microphone')
const blockedTitle = computed(() => `The ${what.value} ${props.failed ? 'didn’t start' : 'is blocked'}`)
const blockedDetail = computed(() => `Parents won’t ${props.cameraOnly ? 'see' : 'see or hear'} this room until ${props.failed ? 'it works' : 'you allow it'}.`)
const room = computed(() => roomName.value ?? 'This room')
/** Set to Allow for good, as far as Safari says: it answers "granted" for minutes either way. */
const looked = ref(false)
const allowed = (): void => {
  if (props.captureCheck?.state !== 'asks') return props.setUp.close()
  looked.value = true
  emit('check-capture')
}
watch(() => props.captureCheck?.state, state => { if (looked.value && state !== 'asks') props.setUp.close() })

// Whoever uses a screen reader or a keyboard lands on what is new.
const panel = ref<HTMLElement | null>(null)
const follow = async (): Promise<void> => {
  await nextTick()
  if (panel.value) panel.value.scrollTop = 0
  panel.value?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true })
}
watch(step, follow)

const canLeave = computed(() => step.value !== 'approving')
const onKey = (event: KeyboardEvent): void => {
  props.setUp.touch()
  if (event.key !== 'Escape' || !canLeave.value) return
  event.stopPropagation()
  props.setUp.close()
}
onMounted(() => {
  void follow()
  document.addEventListener('keydown', onKey, true)
})
onBeforeUnmount(() => document.removeEventListener('keydown', onKey, true))
</script>

<template>
  <div ref="panel" class="set-up" role="dialog" aria-modal="true" aria-labelledby="set-up-title" data-testid="nursery-set-up" :data-step="step" @pointerdown.capture="setUp.touch()">
    <ScrollMore />
    <div class="set-up__card">
      <template v-if="step === 'camera'">
        <h2 id="set-up-title" class="set-up__title" tabindex="-1">Allow the camera and microphone</h2>
        <p class="set-up__text">Parents see and hear this room through them. They stay off until a parent watches.</p>
        <p class="set-up__text" role="status">{{ asking ? 'Tap Allow in the question on this screen.' : 'One moment…' }}</p>
        <button class="set-up__link" @click="setUp.withoutCamera()">Finish setup without it</button>
        <button class="set-up__link" @click="setUp.close()">Cancel</button>
      </template>

      <template v-else-if="step === 'blocked'">
        <h2 id="set-up-title" class="set-up__title set-up__title--warning" tabindex="-1">{{ blockedTitle }}</h2>
        <p class="set-up__text">{{ blockedDetail }}</p>
        <p v-if="failed" class="set-up__text">Another app may be using it. Close other apps, then try again.</p>
        <SafariAllowSteps v-else-if="steps" class="set-up__steps" />
        <p v-else-if="captureHelp" class="set-up__text">{{ captureHelp }}</p>
        <button class="set-up__main" @click="setUp.tryCamera()">Try again</button>
        <button class="set-up__link" @click="setUp.withoutCamera()">Finish setup without it</button>
        <button class="set-up__link" @click="setUp.close()">Cancel</button>
      </template>

      <template v-else-if="step === 'making' || step === 'code'">
        <h2 id="set-up-title" class="set-up__title" tabindex="-1">Scan this with the phone you watch on</h2>
        <p v-if="note" class="set-up__text set-up__note" role="status">{{ note }}</p>
        <div class="set-up__code">
          <img v-if="qr" :src="qr" alt="One-time code that sets up this device">
          <p v-else role="status">Making a new code…</p>
        </div>
        <p class="set-up__text">Open RiseLight there, tap <b>•••</b>, then <b>Scan an iPad’s code</b>.</p>
        <p class="set-up__text">First time with RiseLight? Scan it with the phone’s camera.</p>
        <p v-if="offline" class="set-up__warning" role="alert">No answer from the server. Checking again…</p>
        <p v-if="asking" class="set-up__warning" role="alert">Tap Allow in the question on this screen, or parents won’t see or hear this room.</p>
        <p v-else-if="broken" class="set-up__warning" role="alert">{{ blockedTitle }}. {{ blockedDetail }}</p>
        <p v-if="overnight" class="set-up__warning">{{ overnight }}</p>
        <p v-else-if="inSafari" class="set-up__hint">The RiseLight iPad app is the most reliable: it keeps this setup and asks for the camera only once. If you have it, set up there instead. Safari can erase this setup after 7 days without a tap here.</p>
        <button class="set-up__link" @click="setUp.close()">Cancel</button>
      </template>

      <template v-else-if="step === 'failed'">
        <h2 id="set-up-title" class="set-up__title" tabindex="-1">No code yet</h2>
        <p class="set-up__text" role="alert">{{ error }}</p>
        <button class="set-up__main" @click="setUp.tryAgain()">Try again</button>
        <button class="set-up__link" @click="setUp.close()">Close</button>
      </template>

      <template v-else-if="step === 'join' && claim">
        <h2 id="set-up-title" class="set-up__title" tabindex="-1">Use this iPad for {{ claim.nurseryName }}?</h2>
        <p class="set-up__text">Asked by <b>{{ claim.requestedBy }}</b>{{ claim.familyName ? `, in “${claim.familyName}”` : '' }}</p>
        <p class="set-up__number">{{ claim.fingerprint }}</p>
        <p class="set-up__text">Approve only if the phone shows the same number. Everyone who watches your rooms can then watch this one.</p>
        <p v-if="claim.replaces" class="set-up__text">It takes the place of the device there now.</p>
      </template>
      <template v-else-if="step === 'first' && first">
        <h2 id="set-up-title" class="set-up__title" tabindex="-1">Start a new family with {{ first.displayName }}?</h2>
        <p class="set-up__number">{{ first.fingerprint }}</p>
        <p class="set-up__text">Approve only if the phone shows the same number. It can then watch this room, and add and remove people.</p>
        <p class="set-up__text">Phones that watch your other rooms won’t see this one.</p>
      </template>
      <template v-else-if="step === 'approving'">
        <h2 id="set-up-title" class="set-up__title" tabindex="-1">Approving…</h2>
        <p v-if="error" class="set-up__warning" role="alert">{{ error }}</p>
      </template>

      <template v-else-if="step === 'confirm' && claim">
        <h2 id="set-up-title" class="set-up__title" tabindex="-1">Now confirm on {{ claim.requestedBy }}</h2>
        <p class="set-up__number">{{ claim.fingerprint }}</p>
        <p class="set-up__text">Nothing has changed yet.</p>
        <p v-if="error || offline" class="set-up__warning" role="alert">{{ error ?? 'No answer from the server. Checking again…' }}</p>
        <button class="set-up__link" :disabled="deciding" @click="setUp.decide('reject')">Cancel</button>
      </template>

      <template v-else-if="step === 'connected'">
        <h2 id="set-up-title" class="set-up__title" :class="{ 'set-up__title--warning': camera === 'missing' }" tabindex="-1">{{ camera === 'live' ? `${room} is connected` : camera === 'checking' ? `Connecting ${roomName ?? 'this room'}…` : `${room} isn’t connected yet` }}</h2>
        <p v-if="cancelledLate" class="set-up__warning" role="alert">The phone confirmed before you cancelled. To take this device out, an owner or admin can tap ••• on their phone, then Rooms, and tap Remove next to {{ room }}. If it is the only room, they can replace its device there instead.</p>
        <template v-if="camera === 'missing'">
          <p class="set-up__warning" role="alert">It was added, but nobody can watch it yet. Check the Wi-Fi, then check again.</p>
          <button class="set-up__main" @click="setUp.checkCamera()">Check again</button>
          <button class="set-up__link" @click="setUp.close()">Close</button>
        </template>
        <template v-else-if="asking || broken">
          <p class="set-up__warning" role="alert">{{ asking ? 'Tap Allow in the question on this screen, or parents won’t see or hear this room.' : `${blockedTitle}. ${blockedDetail}` }}</p>
          <SafariAllowSteps v-if="!asking && !failed && steps" class="set-up__steps" />
          <p v-else-if="!asking && !failed && captureHelp" class="set-up__text">{{ captureHelp }}</p>
          <button class="set-up__main" @click="setUp.close()">Close</button>
        </template>
        <template v-else-if="steps">
          <p class="set-up__text"><b>One last step.</b> Stop Safari from asking for the camera at night.</p>
          <SafariAllowSteps class="set-up__steps" />
          <p v-if="looked" class="set-up__warning" role="status">Safari doesn’t allow them for good yet. Set both to Allow, then tap again.</p>
          <button class="set-up__main" @click="allowed">I set both to Allow</button>
          <button class="set-up__link" @click="setUp.close()">Later</button>
          <p class="set-up__hint">Until then, a parent may see nothing at night until somebody here taps Allow.</p>
        </template>
        <template v-else>
          <p v-if="overnight" class="set-up__warning" role="alert">{{ overnight }}</p>
          <p v-else class="set-up__text">Look and listen once on the phone before you rely on it. Leave RiseLight open on this screen{{ inApp ? '' : ', and plugged in' }}.</p>
          <button class="set-up__main" @click="setUp.close()">Done</button>
        </template>
      </template>

      <template v-if="step === 'join' || step === 'first'">
        <p v-if="error || offline" class="set-up__warning" role="alert">{{ error ?? 'No answer from the server. Checking again…' }}</p>
        <button class="set-up__main" :disabled="deciding" @click="setUp.decide('approve')">Approve</button>
        <button class="set-up__link" :disabled="deciding" @click="setUp.decide('reject')">Reject</button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.set-up {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: rgba(3, 7, 18, 0.96);
  color: #fff;
  padding: max(1rem, env(safe-area-inset-top, 0px)) max(1rem, env(safe-area-inset-right, 0px))
    max(1rem, env(safe-area-inset-bottom, 0px)) max(1rem, env(safe-area-inset-left, 0px));
}
/* In the middle, but never above the top, where nothing could scroll to it. */
.set-up__card { @apply w-full max-w-md m-auto rounded-2xl bg-gray-900 border border-gray-700 p-6 flex flex-col items-center text-center gap-3; }
.set-up__title { @apply w-full text-2xl font-semibold outline-none; overflow-wrap: anywhere; text-wrap: balance; }
.set-up__title--warning { @apply text-amber-300; }
.set-up__text { @apply w-full text-base text-gray-200; overflow-wrap: anywhere; }
.set-up__note { @apply text-white font-medium; }
.set-up__hint { @apply w-full text-xs text-gray-400 leading-relaxed; }
.set-up__warning { @apply w-full text-sm text-amber-300; overflow-wrap: anywhere; }
.set-up__steps { @apply w-full text-sm text-gray-200; }
.set-up__number { @apply font-mono text-4xl tracking-widest tabular-nums my-2; }
/* The code keeps its place while it is replaced. */
.set-up__code { @apply rounded-xl bg-white text-gray-900 text-sm grid place-items-center overflow-hidden; width: min(16rem, 100%, 60vh); aspect-ratio: 1; }
.set-up__code img { @apply block w-full h-full; }
.set-up__main { @apply w-full rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-medium transition-colors disabled:opacity-60; min-height: 48px; }
.set-up__link { @apply w-full text-sm text-blue-300 disabled:opacity-60; min-height: 44px; }
</style>

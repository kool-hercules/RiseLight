<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { LightMode } from '../types'
import { NAP_OPTIONS } from '../types'
import type { ModeIconName } from '../utils/modes'
import type { SoundIconName } from '../utils/ambient'
import { useSoundLevels } from '../composables/useSoundLevels'
import ModeIcon from './ModeIcon.vue'
import SoundIcon from './SoundIcon.vue'
import CaptureNotice from './CaptureNotice.vue'
import { useStartPage } from '../composables/useStartPage'
import type { CaptureCheck } from '../utils/nurseryStatus'
import UnwatchedNursery from './UnwatchedNursery.vue'
import StagePictures from './StagePictures.vue'
import ScrollMore from './ScrollMore.vue'
import type { Stage } from '../utils/stages'
import { parentIdleMs } from '../utils/parentLayer'

// Everything a parent needs, kept off the kid screen: start/stop, nap, sound,
// settings, help, and tonight's plan. Opened by the child-lock hold (or any tap
// with the lock off); hides itself after 15 seconds of no interaction (two
// minutes while pinned for first run).

const props = defineProps<{
  headline: string
  detail: string
  icon: ModeIconName
  isLit: boolean
  canNap: boolean
  lastNapMinutes: number
  plan: readonly Stage[]
  hasSound: boolean
  isSoundPlaying: boolean
  screenMaySleep: boolean
  pinned: boolean
  lockResetNotice?: boolean // an update turned the stored child lock off; tell the parent once
  childLock: boolean
  brightness: number | null // the current phase's brightness, null while dark
  volume: number
  monitorViewerCount?: number
  /** The camera may not open by itself: offer to ask for permission now. */
  needsCapture?: boolean
  /** They didn't open the last time, for another reason than permission. */
  captureFailed?: boolean
  /** Nothing is known to be wrong, but they may still need somebody to tap Allow. */
  captureCheck?: CaptureCheck | null
  /** What to do when the browser refuses without asking again. */
  captureHelp?: string | null
  /** The baby monitor on this device; without a title it isn't set up. Null where it has none to speak of. */
  monitor?: {
    name: string | null
    title: string | null
    /** Whether phones may be told of sound or motion here. Null while none wants to be. */
    alerts?: 'on' | 'off' | 'unread' | null
    /** Turned off, but this device can't store that. */
    alertsForgotten?: boolean
  } | null
  /** The part of the plan that is on now. */
  current?: LightMode | null
  /** A nursery no phone is linked to. */
  unwatched?: boolean
  /** Changes in Settings were dropped without anybody choosing to. */
  unsavedNote?: boolean
  soundIcon?: SoundIconName | null // the playing sound's glyph, shown by the volume slider
}>()

const emit = defineEmits<{
  'toggle-light': []
  'start-nap': [minutes: number]
  'toggle-sound': []
  'open-settings': []
  'set-up': []
  'change-times': []
  'turn-alerts': [on: boolean]
  'allow-capture': []
  'check-capture': []
  'open-help': []
  'update-brightness': [value: number]
  'update-volume': [value: number]
  close: []
  'dismiss-lock-notice': []
}>()

// The volume row's glyph moves with the sound that's playing.
const soundLevels = useSoundLevels(computed(() => props.isSoundPlaying && Boolean(props.soundIcon)))

// Each browser, and the app, keeps its own setup.
const inApp = Capacitor.isNativePlatform()
const device = useStartPage().isPhoneHere() ? 'phone' : 'iPad'
const ALERTS_LINE = {
  on: 'Alerts can be sent from here.',
  off: 'Alerts are turned off here, for every phone.',
  unread: 'Alerts are off for every phone, because what was saved here can’t be read.'
} as const

const sliderValue = (event: Event): number => Number((event.target as HTMLInputElement).value)

let idleTimer: ReturnType<typeof setTimeout> | null = null

const resetIdle = (): void => {
  if (idleTimer) {
    clearTimeout(idleTimer)
  }
  idleTimer = setTimeout(() => emit('close'), parentIdleMs(props.pinned, showingSteps.value))
}

const showingSteps = ref(false)
watch([() => props.pinned, showingSteps], resetIdle)

// Nap duration sheet.
const napSheetOpen = ref(false)
const napMinutes = ref(props.lastNapMinutes)

const openNapSheet = (): void => {
  napMinutes.value = props.lastNapMinutes
  napSheetOpen.value = true
}

const confirmNap = (): void => {
  napSheetOpen.value = false
  emit('start-nap', napMinutes.value)
}

watch(() => props.canNap, canNap => {
  if (!canNap) {
    napSheetOpen.value = false
  }
})

const panelRef = ref<HTMLElement | null>(null)

onMounted(() => {
  resetIdle()
  window.addEventListener('pointerdown', resetIdle, true)
  window.addEventListener('keydown', resetIdle, true)
  // Focus the region, not a button: the hold that opened this may still be a
  // held Enter key, whose repeats would otherwise "click" Off for now.
  panelRef.value?.focus({ preventScroll: true })
})

onBeforeUnmount(() => {
  if (idleTimer) {
    clearTimeout(idleTimer)
  }
  window.removeEventListener('pointerdown', resetIdle, true)
  window.removeEventListener('keydown', resetIdle, true)
})
</script>

<template>
  <div class="parent-layer">
    <div class="parent-scroll" @click.self="!pinned && emit('close')">
      <ScrollMore />
      <div ref="panelRef" class="parent-center legible outline-none" role="region" aria-label="Parent controls" tabindex="-1">
        <ModeIcon :name="icon" class="w-12 h-12 mx-auto mb-3 text-white/90" />
        <p v-if="monitor || unwatched" class="eyebrow">Night light</p>
        <div class="text-3xl font-semibold mb-1">{{ headline }}</div>
        <div class="text-sm text-white/80 mb-6 min-h-[1.25rem]">{{ detail }}</div>

        <div v-if="unsavedNote" class="screen-warning mb-5" role="status">Your changes weren’t saved.</div>

        <div v-if="screenMaySleep" class="screen-warning mb-5" role="alert">
          Keep RiseLight open, on screen and plugged in. This browser may let the screen sleep.
        </div>

        <div v-if="needsCapture" class="screen-warning mb-5" :class="{ 'screen-warning--unsure': captureCheck }" :role="captureCheck ? undefined : 'alert'" data-testid="allow-capture">
          <CaptureNotice :failed="captureFailed" :check="captureCheck" :help="captureHelp" @allow="emit('allow-capture')" @check="emit('check-capture')" @steps="open => { showingSteps = open }" />
        </div>

        <UnwatchedNursery v-if="unwatched" class="mb-6" @set-up="emit('set-up')" />
        <section v-else-if="monitor" class="monitor-line mb-6" aria-label="Baby monitor" data-testid="monitor-line">
          <p class="eyebrow">Baby monitor</p>
          <template v-if="monitor.title">
            <p class="font-medium break-words">{{ monitor.name ? `${monitor.name}: ` : '' }}{{ monitor.title }}</p>
            <div v-if="monitor.alerts" data-testid="alerts-here">
              <p class="mt-1 text-sm text-white/80" role="status">{{ ALERTS_LINE[monitor.alerts] }}</p>
              <p v-if="monitor.alertsForgotten" class="mt-1 text-sm text-amber-300">This {{ device }} can’t remember that. After a reload they may be on again.</p>
              <button class="control-button mt-3 w-full" @click="emit('turn-alerts', monitor.alerts !== 'on')">{{ monitor.alerts === 'on' ? 'Turn off alerts' : 'Turn on alerts' }}</button>
            </div>
          </template>
          <template v-else>
            <p class="font-medium text-amber-300">Not set up in this {{ inApp ? 'app' : 'browser' }}</p>
            <p class="mt-1 text-sm text-white/80">Nobody can watch through it. {{ inApp ? `Used a browser on this ${device} before? The app` : `Used another browser on this ${device} before? Each one` }} needs its own setup. Your rooms and phones stay.</p>
            <button class="monitor-line__button" @click="emit('set-up')">Set up baby monitor</button>
          </template>
        </section>

        <template v-if="!napSheetOpen">
          <div class="flex flex-wrap justify-center gap-3">
            <button class="control-button text-lg min-w-[150px]" @click="emit('toggle-light')">
              {{ isLit ? 'Off for now' : 'Start now' }}
            </button>
            <button v-if="canNap" class="control-button text-lg min-w-[110px]" @click="openNapSheet">
              Nap
            </button>
          </div>
        </template>

        <div v-else class="nap-sheet" role="dialog" aria-label="Nap length">
          <p class="text-sm text-white/80 mb-3">How long is the nap?</p>
          <div class="timer-row justify-center mb-4">
            <button
              v-for="minutes in NAP_OPTIONS"
              :key="minutes"
              class="timer-chip"
              :class="{ 'timer-chip--active': napMinutes === minutes }"
              :aria-pressed="napMinutes === minutes"
              @click="napMinutes = minutes"
            >
              {{ minutes < 60 ? `${minutes}m` : minutes % 60 === 0 ? `${minutes / 60}h` : `${Math.floor(minutes / 60)}h ${minutes % 60}m` }}
            </button>
          </div>
          <div class="flex justify-center gap-3">
            <button class="control-button" @click="confirmNap">Start nap</button>
            <button class="control-button bg-transparent" @click="napSheetOpen = false">Cancel</button>
          </div>
        </div>

        <!-- The two things a parent reaches for at 2 AM, without opening settings. -->
        <div v-if="brightness !== null || isSoundPlaying" class="quick-adjust mt-6 mx-auto max-w-[16rem] space-y-3">
          <label v-if="brightness !== null" class="quick-row">
            <ModeIcon name="sun" class="w-4 h-4 shrink-0 text-white/60" />
            <input
              type="range"
              min="0"
              max="100"
              step="1"
              class="slider flex-1"
              :value="brightness"
              aria-label="Brightness for this part of the routine"
              @input="emit('update-brightness', sliderValue($event))"
            >
          </label>
          <label v-if="isSoundPlaying" class="quick-row">
            <SoundIcon v-if="soundIcon" :name="soundIcon" :levels="soundLevels" class="w-5 h-5 shrink-0 text-white/70" data-test="playing-sound-icon" />
            <svg v-else class="w-4 h-4 shrink-0 text-white/60" fill="none" stroke="currentColor" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M11 5L6 9H2v6h4l5 4V5z" />
              <path d="M15.5 8.5a5 5 0 010 7" />
            </svg>
            <input
              type="range"
              min="0"
              max="100"
              step="1"
              class="slider flex-1"
              :value="volume"
              aria-label="Sound volume"
              @input="emit('update-volume', sliderValue($event))"
            >
          </label>
        </div>

        <section v-if="plan.length" class="plan mt-8" aria-labelledby="plan-title">
          <h2 id="plan-title" class="mb-3 text-sm text-white/80">Tonight’s plan</h2>
          <StagePictures :stages="plan" :current="current" :dim="isLit" />
          <button class="control-button mt-3" @click="emit('change-times')">Change times</button>
        </section>

        <p v-if="monitorViewerCount" class="mt-5 text-xs text-green-200" role="status">
          ● {{ monitorViewerCount }} {{ monitorViewerCount === 1 ? 'viewer' : 'viewers' }} watching
        </p>

        <div v-if="lockResetNotice" class="lock-reset-notice mt-6" data-testid="lock-reset-notice" role="status">
          <p>The child lock was turned off in this update. To lock the screen again, hold the top-right corner for 2 seconds, or switch Child lock on in Settings.</p>
          <button type="button" class="settings-button px-4 text-sm text-white mt-2" @click="emit('dismiss-lock-notice')">Got it</button>
        </div>

        <p v-if="pinned" class="first-run-hint mt-8" role="status">
          <template v-if="childLock">Hold the top-right corner for 2 seconds to open these controls later.</template>
          <template v-else>Tap anywhere to open these controls later. Hold the top-right corner for 2 seconds to lock the screen.</template>
        </p>
      </div>
    </div>

    <div class="corners" @click.self="!pinned && emit('close')">
      <div class="corner">
        <button class="settings-button" aria-label="Open settings" @click="emit('open-settings')">
          <svg class="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
        </button>
        <button class="settings-button" aria-label="How RiseLight works" @click="emit('open-help')">
          <svg class="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M9.5 9.2a2.5 2.5 0 015 .1c0 1.6-1.7 2-2.4 2.7-.3.3-.6.7-.6 1.5" />
            <path d="M12 17h.01" />
          </svg>
        </button>
      </div>

      <div class="corner">
        <button
          v-if="hasSound"
          class="settings-button"
          :aria-label="isSoundPlaying ? 'Stop sound' : 'Play sound'"
          :aria-pressed="isSoundPlaying"
          @click="emit('toggle-sound')"
        >
          <svg class="w-6 h-6" :class="isSoundPlaying ? 'text-white' : 'text-white/70'" fill="none" stroke="currentColor" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M11 5L6 9H2v6h4l5 4V5z" />
            <template v-if="isSoundPlaying">
              <path d="M15.5 8.5a5 5 0 010 7" />
              <path d="M18.5 5.5a9 9 0 010 13" />
            </template>
            <template v-else>
              <path d="M22 9l-6 6" />
              <path d="M16 9l6 6" />
            </template>
          </svg>
        </button>
        <button class="settings-button corner__done text-sm text-white" @click="emit('close')">
          {{ pinned ? 'Got it' : 'Done' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.parent-layer {
  container: room / size;
  position: absolute;
  inset: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  background: rgba(0, 0, 0, 0.55);
  animation: parent-in 0.25s ease-out;
}

.parent-scroll {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  overflow-y: auto;
  padding: max(1.5rem, env(safe-area-inset-top, 0px)) max(1.5rem, env(safe-area-inset-right, 0px))
    0 max(1.5rem, env(safe-area-inset-left, 0px));
}

.parent-center {
  text-align: center;
  width: 100%;
  max-width: 60rem;
  /* In the middle, but never above the top, where nothing could scroll to it. */
  margin-block: auto;
  flex: none;
}

/* Only the four pictures need the width. */
.parent-center > :not(.plan) { max-width: 24rem; margin-inline: auto; }

/* Everything fits on a short, wide screen: first the pictures give way, then the gaps. */
@container room (min-width: 50rem) {
  .parent-center { display: flex; flex-direction: column; max-height: 100%; }
  .parent-center > * { flex: none; }
  .parent-center > :not(.plan, svg) { width: 100%; }
  .parent-center > .plan { display: flex; flex-direction: column; align-items: center; flex: 0 1 auto; min-height: 14.75rem; }
  .plan > :deep(.stages) { width: 100%; }
  .plan > :not(.stages) { flex: none; }
}
@container room (min-width: 50rem) and (max-height: 48rem) {
  .parent-scroll { padding-top: max(0.5rem, env(safe-area-inset-top, 0px)); }
  .parent-center > svg { width: 2rem; height: 2rem; margin-bottom: 0.25rem; }
  .parent-center > * { margin-bottom: 0.25rem; }
  .parent-center > .quick-adjust { margin-top: 0.25rem; }
  .quick-adjust > * { margin-top: 0; }
  .parent-center > .plan { margin-top: 0.25rem; }
  .plan > * { margin-block: 0 0.5rem; }
  .plan > button { margin-bottom: 0; }
}

.eyebrow { @apply text-xs uppercase tracking-wide text-white/70 mb-1; }
.monitor-line { @apply rounded-xl bg-black/40 px-4 py-3; }
.monitor-line__button { @apply w-full rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-medium transition-colors mt-3; min-height: 48px; }

.legible {
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.6), 0 0 2px rgba(0, 0, 0, 0.5);
}

.quick-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.screen-warning--unsure { color: #e5e7eb !important; background: rgba(31, 41, 55, 0.7) !important; border-color: rgba(75, 85, 99, 0.7) !important; }
.screen-warning {
  font-size: 0.8rem;
  color: #fcd34d;
  background: rgba(120, 53, 15, 0.35);
  border: 1px solid rgba(180, 83, 9, 0.5);
  border-radius: 0.6rem;
  padding: 0.5rem 0.75rem;
}

.lock-reset-notice {
  max-width: 20rem;
  margin-inline: auto;
  padding: 0.75rem 1rem;
  border-radius: 0.75rem;
  background: rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.85);
  font-size: 0.8125rem;
  line-height: 1.4;
  text-align: center;
}

.first-run-hint {
  font-size: 0.8rem;
  color: #fff;
  background: rgba(0, 0, 0, 0.7);
  border-radius: 0.6rem;
  padding: 0.5rem 0.75rem;
}

/* Below the part that scrolls, never over it. */
.corners {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.5rem;
  /* With large text on a small phone the sides give way, not the buttons. */
  --side: min(1rem, 4vw);
  padding: 1rem max(var(--side), env(safe-area-inset-right, 0px)) max(1rem, env(safe-area-inset-bottom, 1rem)) max(var(--side), env(safe-area-inset-left, 0px));
}

.corner {
  display: flex;
  gap: min(0.75rem, 2vw);
}
.corner:last-child { margin-left: auto; }
.corner__done { padding-inline: min(1rem, 4vw); }

@keyframes parent-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .parent-layer {
    animation: none;
  }
}
</style>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { LightMode, LightState } from '../types'
import { SCENE_MODES, sceneColourAmount, sceneOpacity, sceneTintLift } from '../utils/sceneArt'
import { whenServiceWorkerControls } from '../utils/serviceWorkerControl'
import storySmall from '../assets/scenes/bedroom/story-640.webp'
import storyLarge from '../assets/scenes/bedroom/story-1024.webp'
import nightSmall from '../assets/scenes/bedroom/night-640.webp'
import nightLarge from '../assets/scenes/bedroom/night-1024.webp'
import wakeSmall from '../assets/scenes/bedroom/wake-640.webp'
import wakeLarge from '../assets/scenes/bedroom/wake-1024.webp'
import awakeSmall from '../assets/scenes/bedroom/awake-640.webp'
import awakeLarge from '../assets/scenes/bedroom/awake-1024.webp'

// The kid-readable picture: one bunny in its own bedroom, and its pose is the
// rule.
//   story time      sitting up in bed with a book, the lamp on
//   stay in bed     tucked in asleep, lamp off, moon in the window; breathing
//   almost time     eyes opening, one ear up, the window warming; breathing
//   okay to get up  out of bed and stretching, sun in the window
//   idle            nothing
// All four paintings stay mounted (hidden while idle) and crossfade, so a phase
// change is a gentle dissolve and every painting is fetched while the app is
// online, even if it was first opened in the daytime.

const props = defineProps<{
  state: LightState
  progress: number
  color: string
  brightness: number // 0..1
  previewMode: LightMode | null
  muted?: boolean // parent controls are open: step back so their text stays legible
}>()

const ART: Record<LightMode, string> = {
  bedtime: `${storySmall} 640w, ${storyLarge} 1024w`,
  night: `${nightSmall} 640w, ${nightLarge} 1024w`,
  wake: `${wakeSmall} 640w, ${wakeLarge} 1024w`,
  awake: `${awakeSmall} 640w, ${awakeLarge} 1024w`
}

// The two sleeping paintings breathe: a feathered oval copy over the bunny and
// its blanket rises and falls very slightly (see .kid-scene__breath).
const BREATHING: ReadonlySet<LightMode> = new Set(['night', 'wake'])
const partsFor = (mode: LightMode) => (BREATHING.has(mode) ? ['base', 'breath'] : ['base'])

// Mirrors .kid-scene__art's width so the browser picks the right file.
const SIZES = 'min(96vw, 88vh, 40rem)'

const scene = computed<LightState>(() => props.previewMode ?? props.state)
// A preview shows the scene mid-phase.
const p = computed(() => (props.previewMode ? 0.5 : Math.min(1, Math.max(0, props.progress))))

const artStyle = computed(() => ({
  '--scene-color': props.color,
  '--scene-lift': String(sceneTintLift(scene.value, props.color)),
  '--scene-colour-amount': String(sceneColourAmount(scene.value, p.value, props.color)),
  opacity: String(sceneOpacity(scene.value, props.brightness, props.muted ?? false))
}))

// A painting that fails to load is hidden rather than shown as a broken image;
// the glow alone still does the job.
const failed = reactive<Record<string, boolean>>({})

// Load the paintings once the offline worker is in control so they are cached
// for a night without Wi-Fi (native builds ship them locally).
const SERVICE_WORKER_WAIT_MS = 4000
const loadArt = ref(false)
onMounted(async () => {
  const container = Capacitor.isNativePlatform() || import.meta.dev || typeof navigator === 'undefined'
    ? undefined
    : navigator.serviceWorker
  await whenServiceWorkerControls(container, SERVICE_WORKER_WAIT_MS)
  loadArt.value = true
})
</script>

<template>
  <div class="kid-scene" :class="{ 'kid-scene--idle': scene === 'inactive', 'kid-scene--muted': muted }" aria-hidden="true">
    <div class="kid-scene__art" :style="artStyle">
      <div
        v-for="mode in SCENE_MODES"
        :key="mode"
        class="kid-scene__layer"
        :class="{ 'kid-scene__layer--active': mode === scene }"
        :data-scene="mode"
      >
        <template v-if="loadArt && !failed[mode]">
          <div
            v-for="part in partsFor(mode)"
            :key="part"
            class="kid-scene__painting"
            :class="{ 'kid-scene__breath': part === 'breath' }"
          >
            <div class="kid-scene__tinted">
              <img :srcset="ART[mode]" :sizes="SIZES" alt="" decoding="async" draggable="false" @error="failed[mode] = true">
              <div class="kid-scene__tint" />
            </div>
            <img class="kid-scene__colour" :srcset="ART[mode]" :sizes="SIZES" alt="" decoding="async" draggable="false">
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.kid-scene {
  position: absolute;
  /* Clear of the notch, the home indicator and the dim clock. */
  inset:
    max(3.5rem, env(safe-area-inset-top, 0px))
    max(0.5rem, env(safe-area-inset-right, 0px))
    max(1rem, env(safe-area-inset-bottom, 0px))
    max(0.5rem, env(safe-area-inset-left, 0px));
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  container-type: size;
}

.kid-scene--idle {
  visibility: hidden;
}

.kid-scene__art {
  position: relative;
  /* A square that fits the free space in either orientation, at any zoom. */
  width: min(100cqw, 100cqh, 40rem);
  aspect-ratio: 1;
  transition: opacity 0.6s ease;
  /* Feathered edges so the painting melts into the glow instead of ending in
     a hard-edged box. */
  -webkit-mask-image:
    linear-gradient(to right, transparent, #000 7%, #000 93%, transparent),
    linear-gradient(to bottom, transparent, #000 7%, #000 93%, transparent);
  -webkit-mask-composite: source-in;
  mask-image:
    linear-gradient(to right, transparent, #000 7%, #000 93%, transparent),
    linear-gradient(to bottom, transparent, #000 7%, #000 93%, transparent);
  mask-composite: intersect;
}

.kid-scene__layer {
  position: absolute;
  inset: 0;
  opacity: 0;
  transition: opacity 1.6s ease-in-out;
}

.kid-scene__layer--active {
  opacity: 1;
}

.kid-scene__painting {
  position: absolute;
  inset: 0;
}

/* Breathing: a copy of the painting, feathered to an oval over the bunny and
   its blanket, rises about 1.5% from the foot of the bed and settles again,
   roughly ten breaths a minute. The copy sits exactly on the painting at rest,
   so only the slow swell is visible. Still with reduced motion, and while the
   parent controls are open. */
.kid-scene__breath {
  -webkit-mask-image: radial-gradient(ellipse 30% 20% at 47.5% 58%, #000 55%, transparent 100%);
  mask-image: radial-gradient(ellipse 30% 20% at 47.5% 58%, #000 55%, transparent 100%);
  transform-origin: 47.5% 82%;
}

.kid-scene__layer--active .kid-scene__breath {
  animation: kid-scene-breathe 6s ease-in-out infinite;
}

.kid-scene--muted .kid-scene__breath {
  animation-play-state: paused;
}

@keyframes kid-scene-breathe {
  0%, 100% { transform: scale(1, 1); }
  42% { transform: scale(1.004, 1.015); }
}

.kid-scene__layer img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  user-select: none;
  -webkit-user-drag: none;
}

/* The painting's light and dark only, multiplied by the light colour. */
.kid-scene__tinted {
  position: absolute;
  inset: 0;
  isolation: isolate;
}

.kid-scene__tinted img {
  filter: grayscale(1) brightness(var(--scene-lift, 1)) contrast(1.08);
}

.kid-scene__tint {
  position: absolute;
  inset: 0;
  background: var(--scene-color);
  mix-blend-mode: multiply;
  transition: background-color 1s ease;
}

/* The true colours, faded in across the wake ramp. */
.kid-scene__colour {
  opacity: var(--scene-colour-amount, 0);
  transition: opacity 1s ease;
}

@media (prefers-reduced-motion: reduce) {
  .kid-scene__art,
  .kid-scene__layer,
  .kid-scene__tint,
  .kid-scene__colour {
    transition: none;
  }

  .kid-scene__layer--active .kid-scene__breath {
    animation: none;
  }
}
</style>

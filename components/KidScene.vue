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
import nightBreath1 from '../assets/scenes/bedroom/breath/night-1.webp'
import nightBreath2 from '../assets/scenes/bedroom/breath/night-2.webp'
import nightBreath3 from '../assets/scenes/bedroom/breath/night-3.webp'
import nightBreath4 from '../assets/scenes/bedroom/breath/night-4.webp'
import wakeBreath1 from '../assets/scenes/bedroom/breath/wake-1.webp'
import wakeBreath2 from '../assets/scenes/bedroom/breath/wake-2.webp'
import wakeBreath3 from '../assets/scenes/bedroom/breath/wake-3.webp'
import wakeBreath4 from '../assets/scenes/bedroom/breath/wake-4.webp'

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

// The two sleeping paintings breathe. Each frame is a crop of the painting
// around the bunny's chest, warped so the chest, paws and blanket sit a quarter
// step higher than the last (about 11 px of the 1024 px painting at the top of
// the breath; the head and ears stay still). The frames crossfade in turn, so
// the warp, not a blend of offset copies, carries the movement and nothing
// ghosts. See .kid-scene__frames.
const BREATH_FRAMES: Partial<Record<LightMode, readonly string[]>> = {
  night: [nightBreath1, nightBreath2, nightBreath3, nightBreath4],
  wake: [wakeBreath1, wakeBreath2, wakeBreath3, wakeBreath4]
}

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
          <div class="kid-scene__tinted">
            <img :srcset="ART[mode]" :sizes="SIZES" alt="" decoding="async" draggable="false" @error="failed[mode] = true">
            <div v-if="BREATH_FRAMES[mode]" class="kid-scene__frames">
              <img v-for="frame in BREATH_FRAMES[mode]" :key="frame" :src="frame" alt="" decoding="async" draggable="false">
            </div>
            <div class="kid-scene__tint" />
          </div>
          <div class="kid-scene__colour">
            <img :srcset="ART[mode]" :sizes="SIZES" alt="" decoding="async" draggable="false">
            <div v-if="BREATH_FRAMES[mode]" class="kid-scene__frames">
              <img v-for="frame in BREATH_FRAMES[mode]" :key="frame" :src="frame" alt="" decoding="async" draggable="false">
            </div>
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

.kid-scene__layer img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  user-select: none;
  -webkit-user-drag: none;
}

/* Breathing frames: crops of the painting at (205, 451)-(758, 829) of 1024,
   laid exactly over it. Each fades in over the one before as the breath rises
   and back out as it falls: a 2.4 s inhale and a 3.6 s exhale, about ten
   breaths a minute. At rest every frame is clear and the painting shows as
   is. The edges are feathered, where the warp is zero, so the crops' own
   compression never shows as a seam. Only the visible painting breathes; it
   pauses while the parent controls are open and is still with reduced
   motion. */
.kid-scene__frames {
  position: absolute;
  left: calc(205 / 1024 * 100%);
  top: calc(451 / 1024 * 100%);
  width: calc(553 / 1024 * 100%);
  height: calc(378 / 1024 * 100%);
  -webkit-mask-image:
    linear-gradient(to right, transparent, #000 3%, #000 97%, transparent),
    linear-gradient(to bottom, transparent, #000 12%, #000 96%, transparent);
  -webkit-mask-composite: source-in;
  mask-image:
    linear-gradient(to right, transparent, #000 3%, #000 97%, transparent),
    linear-gradient(to bottom, transparent, #000 12%, #000 96%, transparent);
  mask-composite: intersect;
}

.kid-scene__frames img {
  opacity: 0;
}

.kid-scene__layer--active .kid-scene__frames img {
  animation: 6s linear infinite;
}

.kid-scene__layer--active .kid-scene__frames img:nth-child(1) { animation-name: kid-scene-breath-1; }
.kid-scene__layer--active .kid-scene__frames img:nth-child(2) { animation-name: kid-scene-breath-2; }
.kid-scene__layer--active .kid-scene__frames img:nth-child(3) { animation-name: kid-scene-breath-3; }
.kid-scene__layer--active .kid-scene__frames img:nth-child(4) { animation-name: kid-scene-breath-4; }

.kid-scene--muted .kid-scene__frames img {
  animation-play-state: paused;
}

/* Frame n's opacity as the breath passes its quarter, on a cosine-eased
   inhale (0 to 40%) and exhale (40% to 100%). */
@keyframes kid-scene-breath-1 {
  0% { opacity: 0; }
  5.23% { opacity: 0.17; }
  7.46% { opacity: 0.33; }
  9.2% { opacity: 0.5; }
  10.71% { opacity: 0.67; }
  12.07% { opacity: 0.83; }
  13.33% { opacity: 1; }
  80% { opacity: 1; }
  81.9% { opacity: 0.83; }
  83.94% { opacity: 0.67; }
  86.2% { opacity: 0.5; }
  88.81% { opacity: 0.33; }
  92.15% { opacity: 0.17; }
  100% { opacity: 0; }
}

@keyframes kid-scene-breath-2 {
  0% { opacity: 0; }
  13.33% { opacity: 0; }
  14.53% { opacity: 0.17; }
  15.67% { opacity: 0.33; }
  16.78% { opacity: 0.5; }
  17.87% { opacity: 0.67; }
  18.94% { opacity: 0.83; }
  20% { opacity: 1; }
  70% { opacity: 1; }
  71.59% { opacity: 0.83; }
  73.2% { opacity: 0.67; }
  74.83% { opacity: 0.5; }
  76.49% { opacity: 0.33; }
  78.21% { opacity: 0.17; }
  80% { opacity: 0; }
  100% { opacity: 0; }
}

@keyframes kid-scene-breath-3 {
  0% { opacity: 0; }
  20% { opacity: 0; }
  21.06% { opacity: 0.17; }
  22.13% { opacity: 0.33; }
  23.22% { opacity: 0.5; }
  24.33% { opacity: 0.67; }
  25.47% { opacity: 0.83; }
  26.67% { opacity: 1; }
  60% { opacity: 1; }
  61.79% { opacity: 0.83; }
  63.51% { opacity: 0.67; }
  65.17% { opacity: 0.5; }
  66.8% { opacity: 0.33; }
  68.41% { opacity: 0.17; }
  70% { opacity: 0; }
  100% { opacity: 0; }
}

@keyframes kid-scene-breath-4 {
  0% { opacity: 0; }
  26.67% { opacity: 0; }
  27.93% { opacity: 0.17; }
  29.29% { opacity: 0.33; }
  30.8% { opacity: 0.5; }
  32.54% { opacity: 0.67; }
  34.77% { opacity: 0.83; }
  40% { opacity: 1; }
  47.85% { opacity: 0.83; }
  51.19% { opacity: 0.67; }
  53.8% { opacity: 0.5; }
  56.06% { opacity: 0.33; }
  58.1% { opacity: 0.17; }
  60% { opacity: 0; }
  100% { opacity: 0; }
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
  position: absolute;
  inset: 0;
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

  .kid-scene__layer--active .kid-scene__frames img {
    animation: none;
  }
}
</style>

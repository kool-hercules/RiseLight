<script setup lang="ts">
import { computed } from 'vue'
import type { AmbientSoundId, Settings } from '../../types'
import { SLEEP_TIMER_OPTIONS } from '../../types'
import { AMBIENT_SOUNDS } from '../../utils/ambient'
import { useSoundLevels } from '../../composables/useSoundLevels'
import SoundIcon from '../SoundIcon.vue'

const props = defineProps<{
  settings: Settings
  activeSoundId?: AmbientSoundId | null
  isSoundPlaying?: boolean
}>()

const emit = defineEmits<{
  'update-ambient-sound': [id: AmbientSoundId]
  'update-ambient-volume': [value: number]
  'update-sleep-timer': [minutes: number]
  'update-toggle': [key: 'ambientAutoStart', enabled: boolean]
  'update-chime': [enabled: boolean]
  'stop-sound': []
}>()

// Read the analyser only while this section is on screen and audio is playing.
const soundLevels = useSoundLevels(computed(() => Boolean(props.isSoundPlaying)))

const checked = (event: Event): boolean => (event.target as HTMLInputElement).checked

// Tapping the sound that's currently playing stops it; any other tile selects
// and starts that sound. The "Off" tile always stops.
const onSoundTile = (id: AmbientSoundId) => {
  if (props.activeSoundId === id && props.isSoundPlaying) {
    emit('stop-sound')
  } else {
    emit('update-ambient-sound', id)
  }
}

const onVolumeInput = (event: Event) => {
  const value = parseInt((event.target as HTMLInputElement).value)
  if (!isNaN(value)) emit('update-ambient-volume', value)
}
</script>

<template>
  <div class="settings-section">
    <h3 class="settings-section__heading">Sounds</h3>
    <p class="text-xs text-gray-400 mb-3">
      Ambient sound to play while the light is on. Tap to start, tap again to stop.
    </p>

    <div class="sound-grid">
      <button
        v-for="sound in AMBIENT_SOUNDS"
        :key="sound.id"
        @click="onSoundTile(sound.id)"
        :aria-pressed="settings.ambientSound === sound.id"
        class="sound-tile"
        :class="{ 'sound-tile--active': settings.ambientSound === sound.id }"
      >
        <SoundIcon
          :name="sound.icon"
          :levels="activeSoundId === sound.id && isSoundPlaying ? soundLevels : null"
          class="w-6 h-6"
        />
        <span class="sound-label">{{ sound.label }}</span>
        <span
          v-if="activeSoundId === sound.id && isSoundPlaying"
          class="sound-playing"
          aria-label="Playing"
        />
      </button>

      <button
        @click="emit('stop-sound')"
        :aria-pressed="settings.ambientSound === null"
        class="sound-tile"
        :class="{ 'sound-tile--active': settings.ambientSound === null }"
      >
        <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <path d="M11 5L6 9H2v6h4l5 4V5z" />
          <path d="M22 9l-6 6" />
          <path d="M16 9l6 6" />
        </svg>
        <span class="sound-label">Off</span>
      </button>
    </div>

    <label class="block text-xs text-gray-400 mt-4 mb-1">
      Volume: {{ settings.ambientVolume }}%
    </label>
    <input
      type="range"
      min="0"
      max="100"
      step="5"
      :value="settings.ambientVolume"
      @input="onVolumeInput"
      class="slider w-full"
      aria-label="Ambient sound volume"
    >

    <label class="block text-xs text-gray-400 mt-4 mb-1">Sleep timer</label>
    <div class="timer-row">
      <button
        v-for="minutes in SLEEP_TIMER_OPTIONS"
        :key="minutes"
        @click="emit('update-sleep-timer', minutes)"
        :aria-pressed="settings.sleepTimerMinutes === minutes"
        class="timer-chip"
        :class="{ 'timer-chip--active': settings.sleepTimerMinutes === minutes }"
      >
        {{ minutes === 0 ? 'Off' : `${minutes}m` }}
      </button>
    </div>
    <p class="text-xs text-gray-400 mt-2">
      Fades the sound out after this long. The light keeps running.
    </p>

    <label class="flex items-center justify-between gap-4 cursor-pointer mt-6">
      <span>
        <span class="block text-sm font-medium">Start sound at bedtime</span>
        <span class="block text-xs text-gray-400 mt-1">
          Plays the chosen sound when story time begins; stops at “okay to get up”.
        </span>
      </span>
      <input
        type="checkbox"
        role="switch"
        :checked="settings.ambientAutoStart"
        @change="emit('update-toggle', 'ambientAutoStart', checked($event))"
        class="chime-toggle shrink-0"
        aria-label="Start sound at bedtime"
      >
    </label>

    <label class="flex items-center justify-between gap-4 cursor-pointer mt-6">
      <span>
        <span class="block text-sm font-medium">Okay-to-get-up chime</span>
        <span class="block text-xs text-gray-400 mt-1">
          A gentle sound when it becomes okay to get up. Off by default.
        </span>
      </span>
      <input
        type="checkbox"
        role="switch"
        :checked="settings.chimeEnabled"
        @change="emit('update-chime', checked($event))"
        class="chime-toggle shrink-0"
        aria-label="Play a chime when it becomes okay to get up"
      >
    </label>
  </div>
</template>

<style scoped>
.timer-chip {
  min-height: 44px;
}

.slider {
  height: 44px;
  background: transparent;
}

.slider::-webkit-slider-runnable-track {
  height: 8px;
  border-radius: 9999px;
  background: #374151;
}

.slider::-webkit-slider-thumb {
  margin-top: -8px;
}

.slider::-moz-range-track {
  height: 8px;
  border-radius: 9999px;
  background: #374151;
}

/* Sound picker: a responsive grid of tap targets, each ≥ 44px tall. */
.sound-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.5rem;
}

.sound-tile {
  @apply relative flex flex-col items-center justify-center gap-1 bg-gray-800/60 hover:bg-gray-700 text-gray-200 rounded-lg transition-colors;
  min-height: 68px;
  padding: 0.5rem 0.25rem;
  touch-action: manipulation;
}

.sound-tile--active {
  @apply bg-blue-600/30 text-white;
  box-shadow: inset 0 0 0 1.5px #3b82f6;
}

.sound-label {
  @apply text-xs text-center leading-tight;
}

/* A small pulsing dot marking the sound that is actually playing right now. */
.sound-playing {
  @apply absolute rounded-full bg-green-400;
  top: 6px;
  right: 6px;
  width: 8px;
  height: 8px;
  animation: sound-pulse 1.6s ease-in-out infinite;
}

@keyframes sound-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}

@media (prefers-reduced-motion: reduce) {
  .sound-playing {
    animation: none;
  }
}

input[type="range"] {
  touch-action: manipulation;
}
</style>

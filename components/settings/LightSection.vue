<script setup lang="ts">
import type { DaySchedule, LightMode, Settings } from '../../types'
import { MODE_ORDER, MODE_PRESENTATION } from '../../utils/modes'
import ModeIcon from '../ModeIcon.vue'
import ScheduleEditor from '../ScheduleEditor.vue'

defineProps<{ settings: Settings }>()

const emit = defineEmits<{
  'update-schedule': [schedule: DaySchedule[]]
  'update-day': [day: number, patch: Partial<DaySchedule>]
  'update-wake-duration': [duration: number]
  'update-wind-down': [minutes: number]
  'update-awake-hold': [minutes: number]
  'update-toggle': [key: 'autoSchedule' | 'sceneEnabled', enabled: boolean]
  'update-brightness': [state: keyof Settings['brightness'], value: number]
  'update-color': [state: keyof Settings['colors'], color: string]
  'preview-mode': [mode: LightMode]
}>()

const modes = MODE_ORDER.map(key => ({ key, ...MODE_PRESENTATION[key] }))

const checked = (event: Event): boolean => (event.target as HTMLInputElement).checked

const updateBrightness = (state: LightMode, event: Event) => {
  const value = parseInt((event.target as HTMLInputElement).value)
  if (!isNaN(value)) emit('update-brightness', state, value)
}

const updateColor = (state: LightMode, event: Event) => {
  const value = (event.target as HTMLInputElement).value
  if (value) emit('update-color', state, value)
}
</script>

<template>
  <div class="settings-section">
    <h3 class="settings-section__heading">Routine</h3>
    <ScheduleEditor
      :settings="settings"
      @update-schedule="schedule => emit('update-schedule', schedule)"
      @update-day="(day, patch) => emit('update-day', day, patch)"
      @update-wake-duration="minutes => emit('update-wake-duration', minutes)"
      @update-wind-down="minutes => emit('update-wind-down', minutes)"
      @update-awake-hold="minutes => emit('update-awake-hold', minutes)"
      @update-auto-schedule="enabled => emit('update-toggle', 'autoSchedule', enabled)"
    />

    <h3 class="settings-section__heading mt-8">Colors &amp; brightness</h3>
    <p class="text-xs text-gray-500 mb-3">Tap Preview to see any color fill the screen.</p>

    <label class="flex items-center justify-between gap-4 cursor-pointer mb-4">
      <span>
        <span class="block text-sm font-medium">Show picture</span>
        <span class="block text-xs text-gray-500 mt-1">
          A simple moon-and-sun scene little ones can read. Off: just the glow.
        </span>
      </span>
      <input
        type="checkbox"
        role="switch"
        :checked="settings.sceneEnabled"
        @change="emit('update-toggle', 'sceneEnabled', checked($event))"
        class="chime-toggle shrink-0"
        aria-label="Show picture"
      >
    </label>

    <div
      v-for="mode in modes"
      :key="mode.key"
      class="mb-4 p-4 bg-gray-800/50 rounded-lg"
    >
      <div class="flex items-center justify-between mb-1">
        <span class="flex items-center gap-2 text-sm font-medium text-gray-200">
          <ModeIcon :name="mode.icon" class="w-5 h-5 text-gray-300" />
          {{ mode.label }}
        </span>
        <input
          type="color"
          :value="settings.colors[mode.key]"
          @input="updateColor(mode.key, $event)"
          class="color-swatch"
          :aria-label="`${mode.label} color`"
        >
      </div>
      <p class="text-xs text-gray-500 mb-2">{{ mode.settingHelp }}</p>
      <div class="mb-3">
        <label class="block text-xs text-gray-400 mb-1">
          Brightness: {{ settings.brightness[mode.key] }}%
        </label>
        <input
          type="range"
          min="0"
          max="100"
          step="5"
          :value="settings.brightness[mode.key]"
          @input="updateBrightness(mode.key, $event)"
          class="slider w-full"
          :aria-label="`${mode.label} brightness`"
        >
      </div>
      <button @click="emit('preview-mode', mode.key)" class="preview-button">
        Preview
      </button>
    </div>
  </div>
</template>

<style scoped>
/* Touch-friendly color swatch (>= 44px hit area) */
.color-swatch {
  @apply bg-transparent border-0 rounded cursor-pointer;
  width: 44px;
  height: 44px;
}

/* Preview as a real, tappable button rather than a tiny text link */
.preview-button {
  @apply w-full bg-gray-700/60 hover:bg-gray-600 text-blue-200 text-sm rounded-lg transition-colors;
  min-height: 44px;
}

input[type="range"] {
  touch-action: manipulation;
}
</style>

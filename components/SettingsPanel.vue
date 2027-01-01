<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { AmbientSoundId, DaySchedule, LightMode, PictureChoice, Settings } from '../types'
import type { MonitorConnectionState } from '../types/monitor'
import type { CaptureCheck, NurseryStatus } from '../utils/nurseryStatus'
import type { SettingsSectionId } from '../utils/settingsSections'
import SettingsShell from './settings/SettingsShell.vue'
import LightSection from './settings/LightSection.vue'
import SoundSection from './settings/SoundSection.vue'
import NurserySection from './settings/NurserySection.vue'
import PeopleSection from './settings/PeopleSection.vue'
import DevicesSection from './settings/DevicesSection.vue'
import AccountSection from './settings/AccountSection.vue'
import { MODE_PRESENTATION } from '../utils/modes'

interface Props {
  isOpen: boolean
  settings: Settings
  previewMode: LightMode | null
  saveFailed?: boolean
  newerSettingsStored?: boolean
  activeSoundId?: AmbientSoundId | null
  isSoundPlaying?: boolean
  monitorState?: MonitorConnectionState
  monitorViewerCount?: number
  monitorCameraFacing?: 'user' | 'environment'
  monitorError?: string | null
  monitorStatus?: NurseryStatus | null
  needsCapture?: boolean
  captureFailed?: boolean
  captureCheck?: CaptureCheck | null
  captureHelp?: string | null
}

const props = defineProps<Props>()

const emit = defineEmits<{
  'close': []
  'update-schedule': [schedule: DaySchedule[]]
  'update-day': [day: number, patch: Partial<DaySchedule>]
  'update-wake-duration': [duration: number]
  'update-wind-down': [minutes: number]
  'update-awake-hold': [minutes: number]
  'update-toggle': [key: 'autoSchedule' | 'ambientAutoStart' | 'childLock' | 'sceneEnabled' | 'monitorEnabled', enabled: boolean]
  'update-picture': [choice: PictureChoice]
  'flip-monitor-camera': []
  'allow-capture': []
  'check-capture': []
  'set-up-nursery': []
  'capture-steps': [open: boolean]
  'preview-monitor-camera': [element: HTMLVideoElement]
  'stop-monitor-camera-preview': []
  'update-brightness': [state: keyof Settings['brightness'], value: number]
  'update-color': [state: keyof Settings['colors'], color: string]
  'update-chime': [enabled: boolean]
  'update-ambient-sound': [id: AmbientSoundId]
  'update-ambient-volume': [value: number]
  'update-sleep-timer': [minutes: number]
  'stop-sound': []
  'preview-mode': [mode: LightMode]
  'stop-preview': []
  'reset-settings': []
  'show-help': []
}>()

// Which section is open. Kept here, outside the shell, so leaving a color
// preview ("Adjust settings") comes back to the same section. Closing
// settings starts over at the section list.
const section = defineModel<SettingsSectionId | null>('section', { default: null })
watch(() => props.isOpen, open => {
  if (!open) section.value = null
})

// Move focus into the preview dock when it opens so keyboard users land on its
// controls instead of being stranded behind the full-screen preview.
const previewDock = ref<HTMLElement | null>(null)
watch(
  () => props.previewMode,
  mode => {
    if (mode) {
      void nextTick(() => {
        previewDock.value?.querySelector<HTMLButtonElement>('button')?.focus()
      })
    }
  }
)

const previewLabel = computed(() =>
  props.previewMode ? MODE_PRESENTATION[props.previewMode].label : ''
)
const previewBrightness = computed(() =>
  props.previewMode ? props.settings.brightness[props.previewMode] : 0
)
const previewColor = computed(() =>
  props.previewMode ? props.settings.colors[props.previewMode] : '#000000'
)

const updatePreviewBrightness = (event: Event) => {
  const value = parseInt((event.target as HTMLInputElement).value)
  if (props.previewMode && !isNaN(value)) {
    emit('update-brightness', props.previewMode, value)
  }
}

const updatePreviewColor = (event: Event) => {
  const value = (event.target as HTMLInputElement).value
  if (props.previewMode && value) {
    emit('update-color', props.previewMode, value)
  }
}
</script>

<template>
  <template v-if="isOpen">
    <!-- Preview bar: no dark backdrop, so the full-screen preview is visible.
         A slim control sits at the bottom to adjust or exit the preview. -->
    <div
      v-if="previewMode"
      class="preview-dock fixed inset-x-0 bottom-0 z-50 flex justify-center pointer-events-none"
    >
      <div ref="previewDock" class="settings-panel w-full max-w-md pointer-events-auto">
        <div class="flex items-center justify-between mb-3">
          <span class="text-sm font-medium">Previewing “{{ previewLabel }}”</span>
          <input
            type="color"
            :value="previewColor"
            @input="updatePreviewColor"
            class="color-swatch"
            aria-label="Preview color"
          >
        </div>
        <label class="block text-xs text-gray-400 mb-1">
          Brightness: {{ previewBrightness }}%
        </label>
        <input
          type="range"
          min="0"
          max="100"
          step="5"
          :value="previewBrightness"
          @input="updatePreviewBrightness"
          class="slider w-full mb-4"
          aria-label="Preview brightness"
        >
        <div class="flex gap-2">
          <button
            @click="$emit('stop-preview')"
            class="flex-1 control-button"
          >
            Adjust settings
          </button>
          <button
            @click="$emit('close')"
            class="flex-1 bg-gray-700 hover:bg-gray-600 text-white py-2 px-4 rounded-lg transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>

    <!-- Full settings: sidebar on wide screens, one page at a time on phones -->
    <SettingsShell
      v-else
      v-model:section="section"
      :settings="settings"
      :monitor-state="monitorState"
      :monitor-status="monitorStatus"
      :save-failed="saveFailed"
      :newer-settings-stored="newerSettingsStored"
      @close="emit('close')"
    >
      <template #default="{ id }">
        <LightSection
          v-if="id === 'light'"
          :settings="settings"
          @update-schedule="schedule => emit('update-schedule', schedule)"
          @update-day="(day, patch) => emit('update-day', day, patch)"
          @update-wake-duration="minutes => emit('update-wake-duration', minutes)"
          @update-wind-down="minutes => emit('update-wind-down', minutes)"
          @update-awake-hold="minutes => emit('update-awake-hold', minutes)"
          @update-toggle="(key, enabled) => emit('update-toggle', key, enabled)"
          @update-picture="choice => emit('update-picture', choice)"
          @update-brightness="(state, value) => emit('update-brightness', state, value)"
          @update-color="(state, color) => emit('update-color', state, color)"
          @preview-mode="mode => emit('preview-mode', mode)"
        />
        <SoundSection
          v-else-if="id === 'sound'"
          :settings="settings"
          :active-sound-id="activeSoundId"
          :is-sound-playing="isSoundPlaying"
          @update-ambient-sound="soundId => emit('update-ambient-sound', soundId)"
          @update-ambient-volume="value => emit('update-ambient-volume', value)"
          @update-sleep-timer="minutes => emit('update-sleep-timer', minutes)"
          @update-toggle="(key, enabled) => emit('update-toggle', key, enabled)"
          @update-chime="enabled => emit('update-chime', enabled)"
          @stop-sound="emit('stop-sound')"
        />
        <NurserySection
          v-else-if="id === 'nurseries'"
          :enabled="settings.monitorEnabled"
          :state="monitorState ?? 'disabled'"
          :viewer-count="monitorViewerCount ?? 0"
          :camera-facing="monitorCameraFacing ?? 'user'"
          :publisher-error="monitorError"
          :status="monitorStatus"
          :needs-capture="needsCapture"
          :capture-failed="captureFailed"
          :capture-check="captureCheck"
          :capture-help="captureHelp"
          @allow-capture="emit('allow-capture')"
          @set-up="emit('set-up-nursery')"
          @check-capture="emit('check-capture')"
          @capture-steps="open => emit('capture-steps', open)"
          @update-enabled="enabled => emit('update-toggle', 'monitorEnabled', enabled)"
          @flip-camera="emit('flip-monitor-camera')"
          @preview-camera="element => emit('preview-monitor-camera', element)"
          @stop-camera-preview="emit('stop-monitor-camera-preview')"
        />
        <PeopleSection
          v-else-if="id === 'people'"
          :enabled="settings.monitorEnabled"
          @open-section="target => section = target"
        />
        <DevicesSection
          v-else-if="id === 'devices'"
          :settings="settings"
          @update-toggle="(key, enabled) => emit('update-toggle', key, enabled)"
        />
        <AccountSection
          v-else
          @show-help="emit('show-help')"
          @reset-settings="emit('reset-settings')"
        />
      </template>
    </SettingsShell>
  </template>
</template>

<style scoped>
/* Keep the preview dock clear of the notch and home indicator in both
   orientations. */
.preview-dock {
  padding: 1rem;
  padding-bottom: max(1rem, env(safe-area-inset-bottom, 0px));
  padding-left: max(1rem, env(safe-area-inset-left, 0px));
  padding-right: max(1rem, env(safe-area-inset-right, 0px));
}

/* Touch-friendly color swatch (>= 44px hit area) */
.color-swatch {
  @apply bg-transparent border-0 rounded cursor-pointer;
  width: 44px;
  height: 44px;
}

input[type="range"] {
  touch-action: manipulation;
}
</style>

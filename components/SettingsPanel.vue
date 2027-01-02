<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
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
import { resolvePhase, type Override } from '../utils/routine'
import { noteUnsaved, takeUnsaved } from '../utils/unsavedNote'
import { useScheduleDraft } from '../composables/useScheduleDraft'
import type { AppearancePlace } from './settings/AppearancePage.vue'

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
  /** The light's own clock and override, so the schedule says what really happens. */
  currentTime?: Date
  override?: Override | null
  settingsUnread?: boolean
  /** Writes the settings at once. */
  persist?: () => boolean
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
  leaving.value = null
  place.previewed = false
})

const now = computed(() => props.currentTime ?? new Date())
// The schedule's unsaved changes. Kept here, above the sections and the preview.
const plan = useScheduleDraft({
  isOpen: () => props.isOpen,
  settings: () => props.settings,
  now: () => now.value,
  override: () => props.override ?? null,
  saveFailed: () => Boolean(props.saveFailed),
  commits: {
    updateDay: (day, patch) => emit('update-day', day, patch),
    updateWindDown: minutes => emit('update-wind-down', minutes),
    updateWake: minutes => emit('update-wake-duration', minutes),
    updateHold: minutes => emit('update-awake-hold', minutes),
    updateAuto: enabled => emit('update-toggle', 'autoSchedule', enabled),
    persist: () => props.persist?.() ?? true
  }
})
const place = reactive<AppearancePlace>({ stage: 'bedtime', previewed: false })
const openAppearance = (): void => {
  const state = props.previewMode ?? resolvePhase(now.value, props.settings, props.override ?? null).state
  place.stage = state === 'inactive' ? 'bedtime' : state
  plan.selected = null
  plan.page = 'appearance'
}
const closeAppearance = async (): Promise<void> => {
  plan.page = 'schedule'
  await nextTick()
  document.querySelector<HTMLElement>('[data-testid="appearance-link"]')?.focus()
}

// Leaving with unsaved changes asks first, and goes on once they are decided.
const leaving = ref<(() => void) | null>(null)
let leftFrom: HTMLElement | null = null
const leave = (go: () => void): void => {
  if (!plan.dirty) return go()
  leftFrom = document.activeElement as HTMLElement | null
  leaving.value = go
}
const stay = async (): Promise<void> => {
  leaving.value = null
  await nextTick()
  leftFrom?.focus()
}
const discard = (): void => {
  const go = leaving.value
  leaving.value = null
  plan.cancel()
  go?.()
}
const saveAndGo = async (): Promise<void> => {
  const go = leaving.value
  leaving.value = null
  if (await plan.save()) go?.()
}
const close = (): void => leave(() => emit('close'))
const openSection = (next: SettingsSectionId | null): void => leave(() => {
  plan.page = 'schedule'
  plan.selected = null
  section.value = next
})
const toAppearance = (): void => leave(openAppearance)

// Esc closes the nearest thing first. It is caught before the page's own Esc,
// which closes Settings, and only where there is something nearer.
const onEscape = (event: KeyboardEvent): void => {
  if (event.key !== 'Escape' || !props.isOpen) return
  const onLight = (section.value ?? 'light') === 'light'
  if (props.previewMode) emit('stop-preview')
  else if (leaving.value) void stay()
  else if (onLight && plan.selected) {
    const key = plan.selected
    plan.selected = null
    void nextTick(() => document.querySelector<HTMLElement>(`.settings-shell [data-stage="${key}"]`)?.focus())
  } else if (onLight && plan.page === 'appearance') void closeAppearance()
  else if (plan.dirty) close()
  else return
  event.stopPropagation()
  event.preventDefault()
}
onMounted(() => window.addEventListener('keydown', onEscape, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onEscape, true))

// Leaving the page, such as by the browser's Back or a reload, drops the draft.
const onPageHide = (): void => { if (props.isOpen && plan.dirty) noteUnsaved() }
// Back again with the page as it was: nothing is lost after all.
const onPageShow = (event: PageTransitionEvent): void => { if (event.persisted && props.isOpen && plan.dirty) takeUnsaved() }
onMounted(() => {
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', onPageShow)
})
onBeforeUnmount(() => {
  onPageHide()
  window.removeEventListener('pagehide', onPageHide)
  window.removeEventListener('pageshow', onPageShow)
})

// Done and Undo take Save's place: the second tap of a double tap isn't meant for them.
const SECOND_TAP_MS = 500
let savedAt = -SECOND_TAP_MS
const secondTap = (event: MouseEvent): boolean => event.detail > 0 && performance.now() - savedAt < SECOND_TAP_MS
const save = (): Promise<void> => {
  savedAt = performance.now()
  return then(plan.save())
}
const done = (event: MouseEvent): void => { if (!secondTap(event)) close() }
const undo = (event: MouseEvent): void => { if (!secondTap(event)) void then(plan.undo()) }

// A button in the footer goes away once used: the keyboard goes to what says why.
const footer = ref<HTMLElement | null>(null)
const then = async (done: void | Promise<unknown>): Promise<void> => {
  await done
  await nextTick()
  if (document.activeElement && document.activeElement !== document.body) return
  const target = footer.value?.querySelector<HTMLElement>('[tabindex="-1"]') ?? footer.value?.parentElement?.querySelector<HTMLElement>('.footer__primary')
  target?.focus({ preventScroll: true })
}

const keep = ref<HTMLButtonElement | null>(null)
watch(keep, button => button?.focus())

const reload = (): void => window.location.reload()

const STATUS = {
  'saved-off': 'Saved. Automatic nights are off.',
  'saved-tonight': 'Saved. Applies tonight.',
  'saved-later': 'Saved. Tonight stays the same.',
  unsaved: 'Applied now, but this device could not save them. They may be lost after a reload.',
  undone: 'Change undone.',
  'undo-refused': 'These times changed elsewhere. Open them to edit again.'
} as const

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
      :section="section"
      :settings="settings"
      :now="now"
      :monitor-state="monitorState"
      :monitor-status="monitorStatus"
      :save-failed="saveFailed"
      :newer-settings-stored="newerSettingsStored"
      :subpage="plan.page === 'appearance' ? 'Picture, colors & brightness' : null"
      :modal="leaving !== null"
      @update:section="openSection"
      @back="closeAppearance"
      @close="close"
    >
      <template #default="{ id }">
        <LightSection
          v-if="id === 'light'"
          :settings="settings"
          :plan="plan"
          :place="place"
          :now="now"
          :override="override ?? null"
          @appearance="toAppearance"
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

      <template #footer>
        <template v-if="plan.page === 'appearance'">
          <p class="footer__status">Changes apply now.</p>
          <button type="button" class="footer__primary" @click="closeAppearance">Done</button>
        </template>
        <template v-else>
          <div ref="footer" class="footer__status">
            <p v-if="newerSettingsStored">Reload to change the times.</p>
            <p v-else-if="settingsUnread && !plan.status">This device cannot read its saved settings yet.</p>
            <template v-if="plan.dirty">
              <p>Unsaved changes{{ plan.footerScope ? ` · ${plan.footerScope}` : '' }}</p>
              <p v-if="plan.changed.some(path => path === 'windDownMinutes' || path === 'wakeDuration' || path === 'awakeHoldMinutes')">Includes every-night durations.</p>
              <p v-if="plan.blocked" class="footer__blocked" role="status">{{ plan.blocked }}</p>
            </template>
            <p v-else-if="plan.status" :role="plan.status === 'unsaved' ? 'alert' : 'status'" tabindex="-1">{{ STATUS[plan.status] }}{{ plan.savedFrom && ` ${plan.savedFrom}` }}</p>
          </div>
          <div class="footer__actions">
            <button v-if="newerSettingsStored" type="button" class="footer__other" @click="reload">Reload RiseLight</button>
            <template v-if="plan.dirty">
              <button type="button" class="footer__other" @click="then(plan.cancel())">Cancel</button>
              <button type="button" class="footer__primary" :disabled="plan.invalid || plan.conflicts.length > 0 || newerSettingsStored" @click="save">Save changes</button>
            </template>
            <template v-else>
              <button v-if="plan.status === 'unsaved'" type="button" class="footer__other" @click="then(plan.retry())">Retry save</button>
              <button v-if="plan.canUndo" type="button" class="footer__other" @click="undo">Undo</button>
              <button type="button" class="footer__primary" @click="done">Done</button>
            </template>
          </div>
        </template>
      </template>

      <template #modal>
        <div v-if="leaving" class="ask">
          <div class="ask__card" role="alertdialog" aria-modal="true" aria-labelledby="ask-title">
            <h3 id="ask-title">Save your changes?</h3>
            <p v-if="plan.blocked" class="ask__blocked">{{ plan.blocked }}</p>
            <div class="footer__actions">
              <button ref="keep" type="button" class="footer__other" @click="stay">Keep editing</button>
              <button type="button" class="footer__other" @click="discard">Discard changes</button>
              <button type="button" class="footer__primary" :disabled="plan.invalid || plan.conflicts.length > 0 || newerSettingsStored" @click="saveAndGo">Save changes</button>
            </div>
          </div>
        </div>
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

.footer__status { flex: 1 1 12rem; min-width: 0; font-size: 0.875rem; color: #b9bfcb; }
.footer__blocked, .ask__blocked { color: #f5c77e; }
.ask__blocked { margin-bottom: 1rem; }
.footer__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.5rem; margin-left: auto; }
.footer__primary, .footer__other { min-height: 48px; min-width: 44px; padding: 0 1rem; font-weight: 600; border: 1px solid #404957; border-radius: 12px; }
.footer__primary { color: #211910; background: #d8b898; border-color: #d8b898; }
.footer__other { color: #fff3e2; background: #1b2432; }
.footer__primary:disabled { opacity: 0.5; }
.footer__primary:focus-visible, .footer__other:focus-visible { outline: 3px solid #c5a783; outline-offset: 3px; }
.ask { position: absolute; inset: 0; z-index: 5; display: flex; overflow-y: auto; padding: 1rem; background: rgb(5 7 13 / .85); }
.ask__card { margin: auto; max-width: 28rem; padding: 1.25rem; color: #fff3e2; background: #101722; border: 1px solid #404957; border-radius: 16px; }
.ask__card h3 { margin-bottom: 1rem; font-size: 1.25rem; font-weight: 700; }
</style>

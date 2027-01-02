<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Settings } from '../../types'
import type { MonitorConnectionState } from '../../types/monitor'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import { useNurseries } from '../../composables/useNurseries'
import { DEFAULT_SECTION, SETTINGS_SECTIONS, sectionSummaries, type SettingsSectionId } from '../../utils/settingsSections'
import { createCallGate } from '../../utils/callGate'
import { pollDelay } from '../../utils/pollPace'
import type { NurseryStatus } from '../../utils/nurseryStatus'
import SettingsIcon from './SettingsIcon.vue'
import ScrollMore from '../ScrollMore.vue'
import { isPageSeen } from '../../utils/pictureWindow'
import bunnyThumb from '../../assets/settings/bunny-thumb.webp'

// The settings frame. Wide screens (iPad) get a sidebar of sections and a pane
// for the chosen one; narrow screens (phone, or a phone on its side) get a list
// of sections that opens each one as its own page, with Back.
//
// The panel has a fixed size and each section scrolls on its own, so nothing
// a section does (a pairing code appearing, a request being approved) can
// move another section or resize the panel.

const props = defineProps<{
  section: SettingsSectionId | null
  settings: Settings
  /** The light's own clock. */
  now?: Date
  monitorState?: MonitorConnectionState
  monitorStatus?: NurseryStatus | null
  saveFailed?: boolean
  newerSettingsStored?: boolean
  /** A page within the section, with its own title and a way back. */
  subpage?: string | null
  /** A question is up: nothing behind it may be reached. */
  modal?: boolean
}>()

const emit = defineEmits<{
  'update:section': [section: SettingsSectionId | null]
  'close': []
  /** Back from the page within the section. */
  'back': []
}>()

const family = useMonitorFamily()
const nurseries = useNurseries()

// On a wide screen something is always showing; on a narrow one, null is the
// section list.
const shown = computed<SettingsSectionId>(() => props.section ?? DEFAULT_SECTION)
const shownLabel = computed(() => SETTINGS_SECTIONS.find(item => item.id === shown.value)?.label ?? '')
// Light & schedule takes more room than the forms, and keeps its buttons below the page.
const isLight = computed(() => shown.value === 'light')
const onSubpage = computed(() => isLight.value && Boolean(props.subpage))

// Nobody to invite to a light without a monitor.
const sections = computed(() => SETTINGS_SECTIONS.filter(item => item.id !== 'people' || props.settings.monitorEnabled || family.credential.value || props.section === 'people'))
const isParentDevice = computed(() => ['owner', 'viewer'].includes(family.credential.value?.role ?? ''))
const pendingCount = computed(() =>
  (props.settings.monitorEnabled && family.credential.value) || isParentDevice.value
    ? family.pending.value.filter(request => request.canDecide !== false).length
    : 0
)
const summaries = computed(() => sectionSummaries({
  settings: props.settings,
  now: props.now ?? new Date(),
  monitorState: props.monitorState ?? 'disabled',
  monitorTitle: props.monitorStatus?.title,
  devices: family.devices.value,
  pendingCount: pendingCount.value,
  isParentDevice: isParentDevice.value,
  accounts: isParentDevice.value && nurseries.list.value?.accounts === true
}))

const shell = ref<HTMLElement | null>(null)
const body = ref<HTMLElement | null>(null)
const title = ref<HTMLElement | null>(null)
const rows = new Map<SettingsSectionId, HTMLElement>()
const setRow = (id: SettingsSectionId, element: unknown): void => {
  if (element instanceof HTMLElement) rows.set(id, element)
  else rows.delete(id)
}

// Must match the wide-layout media query in the styles below.
const WIDE_LAYOUT = '(min-width: 768px) and (min-height: 560px)'
const isNarrow = (): boolean => typeof window !== 'undefined' && !window.matchMedia(WIDE_LAYOUT).matches

const open = (id: SettingsSectionId): void => emit('update:section', id)
const back = (): void => emit('update:section', null)
const goBack = (): void => {
  if (onSubpage.value) emit('back')
  else back()
}

// What Tab reaches is shown whole, not partly under "More" or the header. "More"
// can stand taller than the room the browser's own scroll leaves it, so this
// looks once it has measured, two frames on. A tap never scrolls.
const showFocused = (event: KeyboardEvent): void => {
  if (event.key !== 'Tab') return
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const active = document.activeElement
    if (!active || !body.value?.contains(active)) return
    const whole = active.closest('label') ?? active
    const own = whole.getBoundingClientRect()
    const view = body.value.getBoundingClientRect()
    const more = body.value.querySelector('[data-testid="scroll-more"]')?.getBoundingClientRect()
    // Its first 4px only fade.
    if (own.top < Math.max(view.top, 0) || own.bottom > Math.min(more ? more.top + 4 : view.bottom, window.innerHeight)) whole.scrollIntoView({ block: 'center' })
  }))
}

// Tab stays inside Settings, or inside its question.
const trap = (event: KeyboardEvent): void => {
  const root = (props.modal ? shell.value?.querySelector<HTMLElement>('[role="alertdialog"]') : shell.value)
  if (!root) return
  const reachable = [...root.querySelectorAll<HTMLElement>('button, input, select, textarea, summary, a[href], [tabindex]')]
    .filter(element => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0)
  if (!reachable.length) return
  const active = document.activeElement
  const at = reachable.indexOf(active as HTMLElement)
  const step = event.shiftKey ? -1 : 1
  // Safari's own Tab passes buttons by and can end up behind the dialog, so from
  // a button the step is taken here. Fields keep their own, for their parts.
  if (at < 0 || active instanceof HTMLButtonElement || at + step < 0 || at + step >= reachable.length) {
    event.preventDefault()
    const from = at < 0 ? (event.shiftKey ? reachable.length : -1) : at
    reachable[(from + step + reachable.length) % reachable.length].focus()
  }
}
watch(() => props.subpage, async () => {
  if (body.value) body.value.scrollTop = 0
  await nextTick()
  if (props.subpage) title.value?.focus({ preventScroll: true })
})

watch(() => props.section, async (next, previous) => {
  if (body.value) body.value.scrollTop = 0
  await nextTick()
  if (!isNarrow()) return
  // Narrow layout swaps pages: put focus where the eye goes.
  if (next) title.value?.focus({ preventScroll: true })
  else if (previous) rows.get(previous)?.focus({ preventScroll: true })
})

// Esc steps back from a section page on a phone; otherwise it falls through to
// the page's own Esc handling, which closes settings.
const onEscape = (event: KeyboardEvent): void => {
  if (props.section && isNarrow()) {
    event.stopPropagation()
    back()
  }
}

// Family list and pairing requests feed the pending badge and the People
// section. Poll only while someone may be joining: an unexpired invitation is
// on screen or a request awaits approval. Otherwise every tick would wake the
// database and query LiveKit for nothing.
// A request from an invite sent by phone can wait all day: slow down after a while.
const POLL_MS = 5000
const gate = createCallGate(70)
let poll: ReturnType<typeof setTimeout> | null = null
let disposed = false
let askedAt = 0
let waitingSince = Date.now()
watch(() => family.pending.value.map(request => request.id).join(), () => { waitingSince = Date.now() })
const isDue = (): boolean => {
  const inviteOpen = Boolean(family.invite.value && !family.inviteExpired.value)
  if (!isPageSeen() || !(inviteOpen || family.pending.value.length > 0)) return false
  // Either way: the clock may have been set back.
  return inviteOpen || Math.abs(Date.now() - askedAt) >= pollDelay(waitingSince, 0)
}
const ask = async (): Promise<void> => {
  if (isDue() && !gate.wait()) {
    askedAt = Date.now()
    await gate.run(() => family.refresh()).catch(() => undefined)
  }
  if (!disposed) poll = setTimeout(ask, POLL_MS)
}
onMounted(async () => {
  shell.value?.focus({ preventScroll: true })
  await family.loadCredential()
  await family.refresh()
  if (!disposed) poll = setTimeout(ask, POLL_MS)
})
onBeforeUnmount(() => {
  disposed = true
  if (poll) clearTimeout(poll)
})
</script>

<template>
  <div class="settings-scrim fixed inset-0 bg-black/50 backdrop-blur-sm z-50" @click="emit('close')">
    <div
      ref="shell"
      class="settings-shell"
      :class="{ 'settings-shell--section': section !== null, 'settings-shell--light': isLight, 'settings-shell--subpage': onSubpage }"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      tabindex="-1"
      @click.stop
      @keydown.esc="onEscape"
      @keydown.tab="trap"
      @keyup="showFocused"
    >
      <nav class="settings-shell__nav" aria-label="Settings sections" :inert="modal || undefined">
        <ScrollMore />
        <header class="settings-shell__brand">
          <span class="settings-shell__scene" :style="{ '--night-glow': settings.colors.night }">
            <img :src="bunnyThumb" alt="" width="56" height="56">
          </span>
          <span class="min-w-0 flex-1">
            <span class="block text-lg font-semibold leading-tight">Settings</span>
            <span class="block text-xs text-gray-400">RiseLight</span>
          </span>
          <button class="settings-shell__close settings-shell__close--nav" aria-label="Close settings" @click="emit('close')">
            <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </header>

        <p v-if="newerSettingsStored" class="settings-shell__warning settings-shell__warning--nav">
          Settings from a newer version of RiseLight are on this device. Reload to get the update.
        </p>
        <p v-else-if="saveFailed" class="settings-shell__warning settings-shell__warning--nav">
          Settings may not be saved on this device. Changes apply now but may not survive a reload.
        </p>

        <ul class="settings-shell__list">
          <li v-for="item in sections" :key="item.id">
            <button
              :ref="element => setRow(item.id, element)"
              class="settings-shell__row"
              :class="{ 'settings-shell__row--current': shown === item.id }"
              :aria-current="section === item.id ? 'page' : undefined"
              :data-section="item.id"
              @click="open(item.id)"
            >
              <SettingsIcon :name="item.icon" class="settings-shell__icon" />
              <span class="settings-shell__row-text">
                <span class="settings-shell__row-label">{{ item.label }}</span>
                <span class="settings-shell__row-summary">{{ summaries[item.id] }}</span>
              </span>
              <span
                v-if="item.id === 'people' && pendingCount > 0"
                class="settings-shell__badge"
                :aria-label="`${pendingCount} waiting for approval`"
              >{{ pendingCount }}</span>
              <svg class="settings-shell__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M9 6l6 6-6 6" />
              </svg>
            </button>
          </li>
        </ul>
      </nav>

      <section class="settings-shell__pane" :aria-label="shownLabel" :inert="modal || undefined">
        <header class="settings-shell__pane-header">
          <button class="settings-shell__back" :class="{ 'settings-shell__back--sub': onSubpage }" @click="goBack">
            <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M15 6l-6 6 6 6" />
            </svg>
            {{ onSubpage ? 'Light & schedule' : 'Settings' }}
          </button>
          <h2 ref="title" class="settings-shell__title" tabindex="-1">{{ onSubpage ? subpage : shownLabel }}</h2>
          <button class="settings-shell__close" aria-label="Close settings" @click="emit('close')">
            <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </header>
        <div ref="body" class="settings-shell__body" :data-section="shown">
          <ScrollMore />
          <p v-if="newerSettingsStored" class="settings-shell__warning">
            This device has settings from a newer version of RiseLight. This copy
            is using defaults and won't save over them: reload to get the update.
            Reset here replaces them.
          </p>
          <p v-else-if="saveFailed" class="settings-shell__warning">
            Settings may not be saved on this device. Storage looks unavailable (for example, private browsing). Changes apply now but may not survive a reload.
          </p>
          <slot :id="shown" />
        </div>
        <footer v-if="isLight" class="settings-shell__footer"><slot name="footer" /></footer>
      </section>
      <slot name="modal" />
    </div>
  </div>
</template>

<style scoped>
.settings-scrim {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  padding-top: max(1rem, env(safe-area-inset-top, 0px));
  padding-bottom: max(1rem, env(safe-area-inset-bottom, 0px));
  padding-left: max(1rem, env(safe-area-inset-left, 0px));
  padding-right: max(1rem, env(safe-area-inset-right, 0px));
}

/* Narrow (phone): one page at a time, the section list or one section. The
   panel's size is fixed by the screen, never by what is inside it. */
.settings-shell {
  --more-over: #111827;
  @apply bg-gray-900/95 backdrop-blur-sm border border-gray-700 rounded-xl shadow-2xl text-white outline-none;
  display: flex;
  flex-direction: column;
  width: min(28rem, 100%);
  height: 100%;
  max-height: 56rem;
  overflow: hidden;
}

.settings-shell__nav {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 1.25rem 1rem 1rem;
}

.settings-shell__pane {
  display: none;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  flex: 1;
}

.settings-shell--section .settings-shell__nav {
  display: none;
}

.settings-shell--section .settings-shell__pane {
  display: flex;
}

.settings-shell__brand {
  @apply flex items-center gap-3 mb-5 px-1;
}

/* The bunny, haloed in the night light's own color. */
.settings-shell__scene {
  @apply shrink-0 rounded-full overflow-hidden;
  width: 3.5rem;
  height: 3.5rem;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--night-glow) 70%, transparent), 0 0 18px color-mix(in srgb, var(--night-glow) 35%, transparent);
}

.settings-shell__scene img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.settings-shell__list {
  @apply flex flex-col gap-1;
}

.settings-shell__row {
  @apply w-full flex items-center gap-3 rounded-xl px-3 text-left transition-colors hover:bg-gray-800/80;
  min-height: 3.75rem;
}

.settings-shell__icon {
  @apply w-6 h-6 shrink-0 text-blue-200;
}

.settings-shell__row-text {
  @apply flex-1 min-w-0;
}

.settings-shell__row-label {
  @apply block text-sm font-medium truncate;
}

/* One line, always: a summary changing never changes the row's height. */
.settings-shell__row-summary {
  @apply block text-xs text-gray-400 truncate;
}

.settings-shell__badge {
  @apply shrink-0 rounded-full bg-amber-400 text-gray-900 text-xs font-semibold text-center tabular-nums;
  min-width: 1.375rem;
  height: 1.375rem;
  line-height: 1.375rem;
  padding: 0 0.375rem;
}

.settings-shell__chevron {
  @apply w-4 h-4 shrink-0 text-gray-500;
}

.settings-shell__pane-header {
  @apply flex items-center gap-2 border-b border-gray-800;
  min-height: 3.75rem;
  padding: 0.5rem 0.75rem;
}

.settings-shell__back {
  @apply flex items-center gap-1 text-sm text-blue-300 rounded-lg px-1;
  min-height: 44px;
}

.settings-shell__title {
  @apply flex-1 min-w-0 truncate text-base font-semibold text-center outline-none;
}

.settings-shell__close {
  @apply shrink-0 flex items-center justify-center text-gray-400 hover:text-white transition-colors rounded-lg;
  width: 44px;
  height: 44px;
}

.settings-shell__close--nav {
  margin-right: -0.5rem;
}

.settings-shell__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 1.25rem 1.25rem 2rem;
}

.settings-shell__warning {
  @apply mb-5 text-xs text-amber-300 bg-amber-900/30 border border-amber-700/50 rounded-lg p-3;
}

.settings-shell__warning--nav {
  @apply mt-0;
}

/* Wide (iPad, desktop): sidebar and pane side by side. Keep in step with
   WIDE_LAYOUT in the script. A phone on its side is
   wide but short, so it keeps the one-page layout. */
@media (min-width: 768px) and (min-height: 560px) {
  .settings-shell {
    flex-direction: row;
    width: min(60rem, 100%);
    height: min(100%, 52rem);
  }

  .settings-shell .settings-shell__nav,
  .settings-shell--section .settings-shell__nav {
    display: flex;
    flex: 0 0 16.5rem;
    @apply border-r border-gray-800 bg-gray-950/40;
  }

  .settings-shell .settings-shell__pane {
    display: flex;
  }

  .settings-shell__row-summary,
  .settings-shell__chevron,
  .settings-shell__back,
  .settings-shell__close--nav,
  .settings-shell__warning--nav {
    display: none;
  }

  .settings-shell__row {
    min-height: 3rem;
  }

  .settings-shell__row--current {
    @apply bg-blue-600/25 text-white;
    box-shadow: inset 0 0 0 1px rgba(59, 130, 246, 0.5);
  }

  .settings-shell__title {
    @apply text-left text-xl pl-3;
  }

  .settings-shell__body {
    padding: 1.5rem 1.75rem 2.5rem;
  }

  .settings-scrim:has(.settings-shell--light) { padding: max(1.5rem, env(safe-area-inset-top, 0px)) max(1rem, env(safe-area-inset-right, 0px)) max(1.5rem, env(safe-area-inset-bottom, 0px)) max(1rem, env(safe-area-inset-left, 0px)); background: rgb(5 7 13 / .9); }
  .settings-shell.settings-shell--light { width: min(85rem, 100%); height: 100%; max-height: 72rem; border-radius: 24px; }
  .settings-shell.settings-shell--light .settings-shell__nav { flex-basis: min(12rem, 28%); }
  .settings-shell--light .settings-shell__back--sub { display: flex; width: auto; }
  .settings-shell.settings-shell--light .settings-shell__row--current { background: #222731; box-shadow: inset 0 0 0 1px #8a765e; }
  .settings-shell--light .settings-shell__title { font-size: 1.625rem; padding-left: 1rem; }
  .settings-shell--light .settings-shell__pane-header { min-height: 4.25rem; flex-wrap: nowrap; }
  .settings-shell--light .settings-shell__body { padding: 0.5rem min(1.75rem, 28px); }
  .settings-shell__footer { min-height: 4.875rem; padding: 0.875rem min(1.75rem, 28px); }

  /* Sections read best at a comfortable line length, even on a big iPad. */
  .settings-shell__body > :deep(.settings-section) {
    max-width: 36rem;
  }
}

/* Light & schedule. */
.settings-shell--light { --more-over: #101722; position: relative; color: #fff3e2; background: #101722; border-color: #404957; line-height: 1.4; }
.settings-shell--light .settings-shell__nav { --more-over: #0b111b; background: #0b111b; }
.settings-shell--light .settings-shell__row-label { white-space: normal; }
/* The pane scrolls with very large text; the title and Close keep their height. */
.settings-shell--light .settings-shell__pane-header { flex: none; border-color: #293241; flex-wrap: wrap; row-gap: 0; padding-block: 0.125rem; }
.settings-shell--light .settings-shell__back { color: #b9bfcb; width: 100%; justify-content: flex-start; }
.settings-shell--light .settings-shell__title { text-align: left; font-size: 1.375rem; white-space: normal; }
.settings-shell--light .settings-shell__body { padding: 0.75rem min(1rem, 16px) 1rem; min-height: 9rem; }
.settings-shell--light .settings-shell__pane { overflow-y: auto; }
.settings-shell__footer { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; min-height: 4.25rem; padding: 0.625rem 1rem; border-top: 1px solid #293241; }

/* A phone gives the plan its whole screen. */
@media (max-width: 767px), (max-height: 559px) {
  .settings-scrim:has(.settings-shell--light.settings-shell--section) { padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px); background: #05070d; }
  .settings-shell--light.settings-shell--section { width: 100%; max-height: none; border: 0; border-radius: 0; }
}
@media (max-height: 559px) {
  .settings-shell--light .settings-shell__pane-header { min-height: 3.5rem; padding-block: 0.25rem; flex-wrap: nowrap; }
  .settings-shell--light .settings-shell__back { width: auto; }
  .settings-shell__footer { min-height: 0; padding-block: 0.375rem; }
}

/* Shared by every section. */
.settings-shell__body :deep(.settings-section__heading) {
  @apply text-sm font-medium mb-3;
}

@media (min-width: 1180px) and (min-height: 560px) {
  .settings-shell.settings-shell--light .settings-shell__nav { flex-basis: min(14rem, 28%); }
}

/* Thin scrollbars for the scrolling parts. */
.settings-shell__nav::-webkit-scrollbar,
.settings-shell__body::-webkit-scrollbar {
  width: 6px;
}

.settings-shell__nav::-webkit-scrollbar-thumb,
.settings-shell__body::-webkit-scrollbar-thumb {
  background: #4b5563;
  border-radius: 3px;
}
</style>

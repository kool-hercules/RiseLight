<template>
  <div class="app-container">
    <NightLight
      :current-color="shownColor"
      :brightness="shownBrightness"
      :is-lit="light.state.value !== 'inactive'"
      :is-preview="shownMode !== null"
      :current-time="currentTime"
      :child-lock="settings.childLock"
      :announcement="announcement"
      :needs-audio-unlock="needsAudioUnlock"
      :screen-may-sleep="screenMaySleep"
      :nursery-status="nurseryState"
      :nursery-name="identity.unfinished.value ? null : identity.name.value"
      :identifying="identity.identifying.value"
      @reveal="handleTap"
      @lock="updateToggle('childLock', true)"
    >
      <template #scene>
        <component
          :is="settings.sceneStyle === 'lines' ? KidSceneLines : KidScene"
          v-if="settings.sceneEnabled"
          :state="light.state.value"
          :progress="progress"
          :color="shownColor"
          :brightness="shownBrightness"
          :preview-mode="shownMode"
          :muted="parentVisible"
          :style="light.scene.value === null ? undefined : { opacity: light.scene.value }"
        />
      </template>
    </NightLight>

    <ParentControls
      v-if="parentVisible && !isFirstVisit"
      :headline="copy.headline"
      :detail="copy.detail"
      :icon="dayLight.shining.value ? 'book' : isLit ? stateIcon(currentState) : 'power'"
      :is-lit="isLit || dayLight.shining.value"
      :can-nap="canNap"
      :last-nap-minutes="settings.lastNapMinutes"
      :plan="plan"
      :has-sound="settings.ambientSound !== null || isSoundPlaying"
      :is-sound-playing="isSoundPlaying"
      :screen-may-sleep="screenMaySleep"
      :pinned="showFirstRunHint"
      :lock-reset-notice="lockResetNotice.show.value"
      :child-lock="settings.childLock"
      :brightness="light.level.value"
      :volume="ambient.volume.value"
      :monitor-viewer-count="monitorPublisher.viewerCount.value"
      :sound-icon="playingSoundIcon"
      :needs-capture="needsCapture"
      :capture-failed="monitorPublisher.failed.value"
      :capture-check="captureCheck"
      :capture-help="captureHelp"
      :monitor="monitorLine"
      :current="currentState === 'inactive' ? null : currentState"
      :unwatched="unwatched"
      :unsaved-note="unsavedNote"
      @set-up="openSetUp"
      @change-times="changeTimes"
      @turn-alerts="monitorPublisher.turnNotices"
      @allow-capture="monitorPublisher.allowCapture"
      @check-capture="monitorPublisher.checkCapture"
      @update-brightness="handleBrightness"
      @update-volume="ambient.setVolume"
      @toggle-light="handleToggleNightLight"
      @start-nap="handleStartNap"
      @toggle-sound="handleToggleSound"
      @open-settings="handleToggleSettings"
      @open-help="openHelp"
      @close="closeParent"
      @dismiss-lock-notice="lockResetNotice.dismiss"
    />

    <SettingsPanel
      v-model:section="settingsSection"
      :is-open="isSettingsOpen"
      :settings="settings"
      :preview-mode="previewMode"
      :save-failed="saveFailed"
      :newer-settings-stored="newerSettingsStored"
      :active-sound-id="activeSoundId"
      :is-sound-playing="isSoundPlaying"
      :monitor-state="monitorPublisher.state.value"
      :monitor-viewer-count="monitorPublisher.viewerCount.value"
      :monitor-camera-facing="monitorPublisher.cameraFacing.value"
      :monitor-error="monitorPublisher.error.value"
      :monitor-status="nurseryState"
      :needs-capture="needsCapture"
      :capture-failed="monitorPublisher.failed.value"
      :capture-check="captureCheck"
      :capture-help="captureHelp"
      :current-time="currentTime"
      :override="runtime.override.value"
      :settings-unread="settingsUnread"
      :persist="saveSettings"
      @allow-capture="monitorPublisher.allowCapture"
      @check-capture="monitorPublisher.checkCapture"
      @capture-steps="open => { settingsShowSteps = open }"
      @set-up-nursery="openSetUp"
      @close="closeSettings"
      @update-schedule="updateSchedule"
      @update-day="updateDaySchedule"
      @update-wake-duration="updateWakeDuration"
      @update-wind-down="updateWindDownMinutes"
      @update-awake-hold="updateAwakeHoldMinutes"
      @update-toggle="updateToggle"
      @update-picture="updatePicture"
      @update-brightness="updateBrightness"
      @update-color="updateColor"
      @update-chime="updateChimeEnabled"
      @update-ambient-sound="ambient.selectSound"
      @update-ambient-volume="ambient.setVolume"
      @update-sleep-timer="ambient.setSleepTimer"
      @stop-sound="ambient.stopSound"
      @flip-monitor-camera="monitorPublisher.flipCamera"
      @preview-monitor-camera="monitorPublisher.previewCamera"
      @stop-monitor-camera-preview="monitorPublisher.stopCameraPreview"
      @preview-mode="startPreview"
      @stop-preview="stopPreview"
      @reset-settings="resetSettings"
      @show-help="handleShowHelp"
    />

    <NurserySetUp
      v-if="nurserySetUp.isOpen.value"
      :set-up="nurserySetUp"
      :camera-only="setUpCameraOnly"
      :failed="monitorPublisher.failed.value"
      :asking="monitorPublisher.asking.value"
      :capture-help="captureHelp"
      :capture-check="captureCheck"
      @check-capture="monitorPublisher.checkCapture"
    />

    <button v-if="offersLight" class="turn-on" @click="turnOn">Turn on</button>

    <FirstVisit
      v-if="isFirstVisit"
      :settings="settings"
      :current-time="currentTime"
      :override="runtime.override.value"
      @save="saveFirstTimes"
      @help="showHelp = true"
      @off="turnOffFirstVisit"
      @unattended="firstVisit.rest"
    />

    <HelpPopover
      v-if="showHelp"
      :stages="plan"
      @close="closeHelp"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { refDebounced } from '@vueuse/core'
import type { LightMode } from '../types'
import { useSettings } from '../composables/useSettings'
import { useNightLight } from '../composables/useNightLight'
import { useOnboarding } from '../composables/useOnboarding'
import { useWakeLock } from '../composables/useWakeLock'
import { useKeepAwake } from '../composables/useKeepAwake'
import { useChime } from '../composables/useChime'
import { useAmbient } from '../composables/useAmbient'
import { useWakeAlarm } from '../composables/useWakeAlarm'
import { describePhase, isSleepPhase, stateIcon } from '../utils/modes'
import type { SettingsSectionId } from '../utils/settingsSections'
import { formatClockTime } from '../utils/time'
import { buildSameSchedule } from '../utils/settings'
import { takeUnsaved } from '../utils/unsavedNote'
import { stagesOf, type Night } from '../utils/stages'
import { AMBIENT_SOUNDS } from '../utils/ambient'
import { useRemoteLight } from '../composables/useRemoteLight'
import { useRemoteSound } from '../composables/useRemoteSound'
import { useRoomControl } from '../composables/useRoomControl'
import { useRoutineAudio } from '../composables/useRoutineAudio'
import { useParentLayer } from '../composables/useParentLayer'
import { useMonitorPublisher } from '../composables/useMonitorPublisher'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { useMonitorDevices } from '../composables/useMonitorDevices'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { useNurseryIdentity } from '../composables/useNurseryIdentity'
import { useNurserySetUp } from '../composables/useNurserySetUp'
import { captureHelp as helpFor } from '../utils/capturePermission'
import { linkedPhones, nurseryStatus, phonesWatching } from '../utils/nurseryStatus'
import { noticeSign, noticeTrouble, reachesServer } from '../utils/roomNotice/noticeSign'
import { useLockResetNotice } from '../composables/useLockResetNotice'
import { useDayLight } from '../composables/useDayLight'
import { useFirstVisit } from '../composables/useFirstVisit'
import { Capacitor } from '@capacitor/core'
import FirstVisit from '../components/FirstVisit.vue'
import type { Times } from '../components/TonightTimes.vue'
import NurserySetUp from '../components/NurserySetUp.vue'
import KidScene from '../components/KidScene.vue'
import KidSceneLines from '../components/KidSceneLines.vue'

const {
  settings,
  isSettingsOpen,
  saveFailed,
  newerSettingsStored,
  settingsUnread,
  monitorSwitchedOff,
  toggleSettings,
  updateSchedule,
  updateDaySchedule,
  updateWakeDuration,
  updateWindDownMinutes,
  updateAwakeHoldMinutes,
  updateToggle,
  updatePicture,
  updateBrightness,
  updateColor,
  updateChimeEnabled,
  updateLastNapMinutes,
  switchMonitor,
  resetSettings,
  saveSettings
} = useSettings()

// Read after useSettings() has loaded (and possibly reset) the stored lock.
const lockResetNotice = useLockResetNotice()

const runtime = useNightLight(settings)
const monitorPublisher = useMonitorPublisher(settings)
const monitorDevices = useMonitorDevices()

// What this device says about itself as a nursery, on the light and in settings.
const identity = useNurseryIdentity()
const family = useMonitorFamily()
const { credential, ready: credentialReady, error: credentialError } = useMonitorCredential()
// The iPad app's keychain keeps this device a nursery when its settings are
// lost. Its monitor goes on then, as nobody may be there to switch it on. While
// they can't be read, it may have been switched off on purpose.
const stopLooking = watch([credential, settingsUnread], ([found, unread]) => {
  if (!found || unread) return
  if (found.role === 'monitor' && !identity.unfinished.value && !monitorSwitchedOff.value && !isSettingsOpen.value) updateToggle('monitorEnabled', true)
  void nextTick(() => stopLooking())
}, { immediate: true })
const setUp = computed(() => credential.value?.role === 'monitor' && !identity.unfinished.value)
const nurseryState = computed(() => settings.value.monitorEnabled && credentialReady.value
  ? nurseryStatus({
    setUp: setUp.value,
    connection: monitorPublisher.state.value,
    viewerCount: monitorPublisher.viewerCount.value,
    publishing: monitorPublisher.publishing.value,
    capture: monitorPublisher.capture.value,
    check: monitorPublisher.captureCheck.value,
    failed: monitorPublisher.failed.value,
    cameraOnly: monitorPublisher.cameraOnly.value,
    cameraRefused: monitorPublisher.cameraRefused.value,
    direct: monitorPublisher.direct.value,
    directSound: monitorPublisher.directSound.value,
    asking: monitorPublisher.asking.value,
    phones: family.loaded.value ? phonesWatching(family.devices.value, identity.name.value) : null,
    error: monitorPublisher.error.value,
    notice: noticeSign(monitorPublisher.noticesHere.value, reachesServer(monitorPublisher.state.value), monitorPublisher.viewerCount.value > 0,
      monitorPublisher.direct.value || monitorPublisher.failed.value || monitorPublisher.asking.value || monitorPublisher.capture.value === 'blocked'),
    noticeOff: Boolean(monitorPublisher.noticesHere.value.offHere),
    noticeTrouble: noticeTrouble(monitorPublisher.noticesHere.value)
  })
  : null)
const needsCapture = computed(() => settings.value.monitorEnabled && setUp.value &&
  (monitorPublisher.failed.value || monitorPublisher.asking.value || (!monitorPublisher.publishing.value && monitorPublisher.capture.value !== 'ready')))
const captureCheck = computed(() => monitorPublisher.failed.value || monitorPublisher.asking.value ? null : monitorPublisher.captureCheck.value)
const setUpCameraOnly = computed(() => monitorPublisher.failed.value ? monitorPublisher.cameraOnly.value : monitorPublisher.cameraRefused.value)
const inBrowser = !Capacitor.isNativePlatform()
/** Certain that this is no nursery, and never was one that somebody still counts on. */
const isOnlyLight = computed(() => credentialReady.value && !credentialError.value && !settingsUnread.value &&
  !credential.value && !settings.value.monitorEnabled)
/**
 * A nursery in a browser that no phone is linked to, and only if that is
 * certain: the server said so, or a set-up was left before any phone took part.
 * Without an answer everything stays as it is for a real one.
 */
const unwatched = computed(() => {
  if (!inBrowser || !credentialReady.value || settingsUnread.value || credential.value?.role !== 'monitor') return false
  if (monitorPublisher.viewerCount.value > 0 || monitorPublisher.direct.value) return false
  if (family.loaded.value) return family.certainFor.value === credential.value.householdId && linkedPhones(family.devices.value).length === 0
  return identity.unfinished.value && !settings.value.monitorEnabled
})
/** The baby monitor's own line in the parent controls. Null on a parent's phone, and while nothing is known. */
const monitorLine = computed(() => {
  const role = credential.value?.role
  if (!credentialReady.value || settingsUnread.value || (role && role !== 'monitor')) return null
  // Only a night light: there is no monitor to warn about. It waits in Settings.
  if (isOnlyLight.value) return null
  if (!setUp.value) return { name: null, title: null }
  const alerts = settings.value.monitorEnabled ? monitorPublisher.noticeSwitch.value : null
  return { name: identity.name.value, title: nurseryState.value?.title ?? 'Off. Nobody can watch', alerts, alertsForgotten: monitorPublisher.noticeSwitchForgotten.value }
})
/** The section of Settings that is open. */
const settingsSection = ref<SettingsSectionId | null>(null)
/** Settings shows how to change something in Safari's own sheet. */
const settingsShowSteps = ref(false)
const captureHelp = computed(() => helpFor(monitorPublisher.capture.value))
// Whether any phone is linked: asked once per connection, and again only until
// there is an answer.
const PHONES_RETRY_MS = 60_000
let phonesTimer: ReturnType<typeof setInterval> | null = null
const askForPhones = (): void => { void family.refresh() }
// Coming back from outside LiveKit is no new connection.
watch([() => ['connected', 'asleep'].includes(monitorPublisher.state.value), () => family.loaded.value], ([connected, loaded], [wasConnected]) => {
  if (connected && !wasConnected) askForPhones()
  if (phonesTimer) clearInterval(phonesTimer)
  phonesTimer = connected && !loaded ? setInterval(askForPhones, PHONES_RETRY_MS) : null
})
onBeforeUnmount(() => { if (phonesTimer) clearInterval(phonesTimer) })
const {
  currentTime,
  phase,
  activeOverride,
  isLit,
  isArmed,
  currentState,
  progress,
  previewMode,
  humanTimeRemaining,
  okayTimeLabel,
  startNow,
  startNap,
  turnOffForNow,
  startPreview,
  stopPreview
} = runtime

// What it shows: the plan, or what a parent changed from a phone.
const light = useRemoteLight(runtime, settings)
// By day the plan is dark. Somebody new in a browser sees the light all the
// same (FirstVisit.vue). Everybody else gets it by a tap, offered only where
// nobody can tell what this device is, or where no phone could watch it.
const { showOnboarding: isNewHere } = useOnboarding()
const firstVisit = useFirstVisit()
const isFirstVisit = computed(() => firstVisit.active.value && inBrowser && isOnlyLight.value)
// Its buttons would get a child past the lock, also one that was turned on in
// another tab. Whoever locks the screen is no new visitor any more.
watch(() => settings.value.childLock, locked => { if (locked) firstVisit.end() }, { immediate: true, flush: 'sync' })
const dayLight = useDayLight({
  dark: computed(() => light.state.value === 'inactive' && !previewMode.value),
  nursery: computed(() => credential.value?.role === 'monitor' && !unwatched.value)
})
const shownMode = computed<LightMode | null>(() => dayLight.shining.value ? 'bedtime' : previewMode.value)
const shownColor = computed(() => dayLight.shining.value ? settings.value.colors.bedtime : light.color.value)
const shownBrightness = computed(() => dayLight.shining.value ? settings.value.brightness.bedtime / 100 : light.brightness.value)
const handleBrightness = (value: number): void => {
  if (!isLit.value) return
  light.here()
  updateBrightness(currentState.value as LightMode, value)
}

// "Tonight's plan": each part with its picture and time, reactive to settings
// and the weekly schedule, so the routine is visible at a glance.
const plan = computed(() => stagesOf(runtime.plan.value as Night, settings.value))

const copy = computed(() => dayLight.shining.value ? {
  headline: 'The light is on',
  detail: settings.value.autoSchedule ? `Tonight starts at ${formatClockTime(runtime.plan.value.windStart)}` : 'Tap Off for now when you’re done.'
} : describePhase({
  state: currentState.value,
  previewMode: previewMode.value,
  overrideKind: activeOverride.value?.kind ?? null,
  autoSchedule: settings.value.autoSchedule,
  storyTimeLabel: formatClockTime(runtime.plan.value.windStart),
  bedtimeLabel: formatClockTime(runtime.plan.value.bedtime),
  okayLabel: okayTimeLabel.value,
  humanTimeRemaining: humanTimeRemaining.value
}))

const announcement = computed(() => {
  const { headline, detail } = copy.value
  return `${/[.!?]$/.test(headline) ? headline : `${headline}.`} ${detail}`
})

// A nap makes no sense once the evening routine is under way.
const canNap = computed(() => !isSleepPhase(phase.value.base) && !isSleepPhase(currentState.value))

// First run pins the parent layer open until the first interaction.
const { showOnboarding: showFirstRunPin, completeOnboarding: dismissFirstRunHint, lookAgain: lookForFirstRun } = useOnboarding()

// Storage answers after all. What else was read from it at the start was nothing.
watch(settingsUnread, unread => {
  if (unread) return
  if (lookForFirstRun()) closeParent()
  lockResetNotice.lookAgain()
  identity.recheckUnfinished()
  monitorDevices.lookAgain()
  if (!runtime.override.value) runtime.restore()
}, { flush: 'sync' })

// Keep the screen awake while the routine is armed — a night light that sleeps
// is useless. useWakeLock covers the web; useKeepAwake is its native
// counterpart (no-op on web).
// Also after a phone switched the light off: nobody is here to wake the screen,
// and the camera would stop with it.
const staysOn = computed(() => isArmed.value || dayLight.shining.value || isFirstVisit.value || (light.keepsAwake.value && settings.value.monitorEnabled))
const wakeLock = useWakeLock(staysOn)
const keepAwake = useKeepAwake(staysOn)

// Warn when armed but nothing is holding the screen on. Debounced so the brief
// gap while the lock is being acquired never flashes the warning.
const screenMaySleep = refDebounced(
  computed(() => staysOn.value && !keepAwake.supported && (!wakeLock.supported.value || !wakeLock.held.value)),
  2000
)

// Native-only: schedule the next week of "okay to get up" notifications so
// they fire even if the app is closed/backgrounded. No-op on the web PWA.
useWakeAlarm(runtime, settings)

// Optional "okay to get up" chime, and ambient sound (white noise, rain, etc).
const chime = useChime(computed(() => settings.value.chimeEnabled))
const ambient = useAmbient()
const activeSoundId = ambient.activeSoundId
const isSoundPlaying = ambient.isPlaying
// Its own sound would otherwise count as sound in the room, and the light a phone changed as movement.
// A phone's volume takes up to 20 seconds: the room is learned again once it is there.
watch([isSoundPlaying, activeSoundId, ambient.volume, ambient.isGliding], () => monitorPublisher.ownSoundChanged())
watch(light.fading, () => monitorPublisher.ownLightChanged())
const playingSoundIcon = computed(() =>
  AMBIENT_SOUNDS.find(sound => sound.id === activeSoundId.value)?.icon ?? null
)

const { needsAudioUnlock, startAmbient, primeAudio, phoneDecided } = useRoutineAudio({
  // Not the light a phone switched on or off: the sound goes on as planned.
  currentState: light.soundState,
  settings,
  isArmed,
  chime,
  ambient,
  mayChime: () => currentState.value === 'awake'
})

useRoomControl({
  light,
  sound: useRemoteSound({ ambient, settings, currentTime: runtime.currentTime, override: light.soundOverride, decided: phoneDecided }),
  camera: monitorPublisher,
  credential,
  on: () => settings.value.monitorEnabled && setUp.value,
  listen: monitorPublisher.listenToPhones
})

// "Start now" / "Off for now". Starting is a guaranteed gesture, so unlock
// audio there too.
const handleToggleNightLight = () => {
  dismissFirstRunHint()
  light.here()
  if (dayLight.shining.value) {
    dayLight.turnOff()
  } else if (isLit.value) {
    turnOffForNow()
  } else {
    void primeAudio()
    startNow()
  }
}

const handleStartNap = (minutes: number) => {
  dismissFirstRunHint()
  void primeAudio()
  light.here()
  dayLight.turnOff()
  updateLastNapMinutes(minutes)
  startNap(minutes)
}

// Main-screen speaker button: start the saved sound (this tap unlocks audio) or
// stop it if it's already playing.
const handleToggleSound = () => {
  if (isSoundPlaying.value) {
    ambient.stopPlayback()
  } else if (settings.value.ambientSound) {
    void ambient.prime()
    void startAmbient(settings.value.ambientSound)
  }
}

const {
  showHelp,
  showFirstRunHint,
  parentVisible,
  openParent,
  closeParent,
  openHelp,
  closeHelp,
  closeSettings,
  handleToggleSettings,
  handleShowHelp
} = useParentLayer({
  childLock: computed(() => settings.value.childLock),
  isSettingsOpen,
  showsSteps: settingsShowSteps,
  toggleSettings,
  stopPreview,
  // Only in the app, after its question. A nursery never introduces itself.
  firstRun: { pinned: computed(() => showFirstRunPin.value && !inBrowser && credential.value?.role !== 'monitor'), dismiss: dismissFirstRunHint },
  toggleLight: handleToggleNightLight
})

// Said in the parent controls only, never on the light: changes that were dropped.
const unsavedNote = ref(false)
watch(() => parentVisible.value && !isFirstVisit.value, visible => { unsavedNote.value = visible && takeUnsaved() }, { immediate: true })

// Setting this device up as a nursery, on a screen of its own.
const nurserySetUp = useNurserySetUp({
  ready: computed(() => credentialReady.value && !settingsUnread.value),
  enabled: computed(() => settings.value.monitorEnabled),
  setEnabled: switchMonitor,
  publisher: monitorPublisher
})
// A nursery whose monitor is off is never told who could watch, nor one whose
// list got lost. It asks once somebody opens its controls.
watch([parentVisible, credential], () => {
  if (inBrowser && parentVisible.value && credential.value?.role === 'monitor' && family.certainFor.value !== credential.value.householdId) askForPhones()
}, { immediate: true })

/** A dark screen that says how to light it, and nothing else. */
const offersLight = computed(() => {
  if (light.state.value !== 'inactive' || previewMode.value || dayLight.shining.value || isFirstVisit.value) return false
  if (parentVisible.value || isSettingsOpen.value || showHelp.value || nurserySetUp.isOpen.value) return false
  // A nursery that is known, and can be watched, is never touched.
  // Nor is one with its child lock on: a tap there does nothing.
  if (credential.value) return unwatched.value && !settings.value.childLock
  return settingsUnread.value || credentialError.value !== null || (inBrowser && isOnlyLight.value && isNewHere.value)
})
/** The first screen comes back for ten more minutes, not for good: this may be an iPad that lost everything. */
const turnOn = (): void => {
  if (firstVisit.rested.value && !settings.value.childLock && !credential.value && isOnlyLight.value) firstVisit.wake()
  else dayLight.turnOn()
}
const handleTap = (): void => {
  if (firstVisit.rested.value && !settings.value.childLock && offersLight.value) turnOn()
  else openParent()
}
const saveFirstTimes = (times: Times): void => {
  updateSchedule(buildSameSchedule({ bedtime: times.bedtime, okayTime: times.okayTime }))
  updateWindDownMinutes(times.windDown)
  updateWakeDuration(times.wake)
  updateAwakeHoldMinutes(times.hold)
  dismissFirstRunHint()
  firstVisit.end()
  // By day it is dark from here on: the controls say when it begins.
  openParent()
}
const turnOffFirstVisit = (): void => {
  dismissFirstRunHint()
  firstVisit.end()
  if (isLit.value) turnOffForNow()
  openParent()
}
const changeTimes = (): void => {
  openedBy = 'Change times'
  handleToggleSettings()
  settingsSection.value = 'light'
}

// Closing Settings puts the keyboard back on what opened it. The controls are
// drawn anew by then, so the button is found again by its name.
let openedBy = 'Open settings'
watch(isSettingsOpen, async open => {
  if (open) return
  const name = openedBy
  openedBy = 'Open settings'
  await nextTick()
  ;[...document.querySelectorAll<HTMLButtonElement>('.parent-layer button')]
    .find(button => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === name)?.focus()
})

const openSetUp = (): void => {
  closeSettings()
  closeParent()
  void nurserySetUp.open()
}

// Prevent context menu on long press (for mobile)
const handleContextMenu = (event: Event) => {
  event.preventDefault()
}

onMounted(() => document.addEventListener('contextmenu', handleContextMenu))
onBeforeUnmount(() => document.removeEventListener('contextmenu', handleContextMenu))
</script>

<style scoped>
.app-container {
  @apply w-full h-full relative overflow-hidden;
}
.turn-on {
  @apply absolute left-1/2 -translate-x-1/2 rounded-2xl border border-white/25 px-6 text-white/60 hover:text-white;
  z-index: 15;
  min-height: 48px;
  bottom: max(2rem, calc(env(safe-area-inset-bottom, 0px) + 1rem));
}
</style>

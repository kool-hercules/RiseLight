<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Capacitor } from '@capacitor/core'
import { BrowserQRCodeReader, type IScannerControls } from '@zxing/browser'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
import { randomSecret, parsePairingPayload } from '../utils/monitorSecurity'
import { getPairingStatus, redeemPairingInvite } from '../utils/monitorApi'
import { createPairingPoll, type PairingPoll } from '../utils/pairingPoll'
import { useLostSoundRing } from '../composables/useLostSoundRing'
import { useMonitorViewer } from '../composables/useMonitorViewer'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { nurseryNameIn } from '../utils/nurseryNames'
import { useNoPictureReason } from '../composables/useNoPictureReason'
import { useFamilyInvites, useFamilyInvitesPolling } from '../composables/useFamilyInvites'
import { useFamilyRooms } from '../composables/useFamilyRooms'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { usePendingJoin } from '../composables/usePendingJoin'
import { addNurseryWanted, offerJoinInvite, parseJoinPayload } from '../utils/joinInvite'
import FamilyInvites from '../components/family/FamilyInvites.vue'
import FamilyPeople from '../components/family/FamilyPeople.vue'
import { NIGHT_VIEW_CURVES, nightViewFilterId, useNightView } from '../composables/useNightView'
import { LOCAL_NETWORK_OFF, NOTIFICATIONS_OFF, notificationsHere } from '../utils/nativeMonitorAudio'
import { LISTEN_BOOST_LABELS, nextListenBoost } from '../utils/listenBoost'
import LostSoundRing from '../components/monitor/LostSoundRing.vue'
import NurserySwitcher from '../components/monitor/NurserySwitcher.vue'
import NurseryAdd from '../components/monitor/NurseryAdd.vue'
import NurseryManager from '../components/monitor/NurseryManager.vue'
import RoomAlarm from '../components/monitor/RoomAlarm.vue'
import TapToListen from '../components/monitor/TapToListen.vue'
import TwoRooms from '../components/monitor/TwoRooms.vue'
import { useNurseries, type NurseryChoice } from '../composables/useNurseries'
import { twoRoomsAvailable, useTwoRooms } from '../composables/useTwoRooms'
import type { Heard } from '../composables/useRoomWatch'
import { useKeepAwake } from '../composables/useKeepAwake'
import { useWakeLock } from '../composables/useWakeLock'

const viewer = useMonitorViewer()
const family = useMonitorFamily()
// Remote invites: the badge on the family button, and the sheet's contents.
const familyInvites = useFamilyInvites()
useFamilyInvitesPolling({ open: false })
const nightView = useNightView()
const nightViewFilters = (['on', 'strong'] as const).map(level => ({ id: nightViewFilterId(level), ...NIGHT_VIEW_CURVES[level] }))
const listenBoostLabel = computed(() => LISTEN_BOOST_LABELS[viewer.listenBoost.value])
const video = ref<HTMLVideoElement | null>(null)
const audio = ref<HTMLAudioElement | null>(null)
const scanVideo = ref<HTMLVideoElement | null>(null)
const scanning = ref(false)
const pairing = ref(false)
const pairingError = ref<string | null>(null)
const inviteText = ref('')
// A room's alarm (utils/roomAlarm.ts) starts at once over the home Wi-Fi, and on
// LiveKit as soon as its sound is here and may play, or is muted: then nothing
// else would ask for the tap it needs. It stays through every
// retry, until the parent stops watching. The iPhone app has its own.
const alarmOn = ref(false)
/** What RoomAlarm knows of the sound: a moving picture alone is not Live. */
const heard = ref<Heard>('none')
/** The alarm couldn't ring now. */
const alarmBlocked = ref(false)
const roomAlarm = ref<InstanceType<typeof RoomAlarm> | null>(null)
watch(alarmOn, on => { if (!on) alarmBlocked.value = false })
const watchesSound = computed(() => !viewer.nativeAudio && ['connected', 'switching', 'reconnecting'].includes(viewer.state.value))
/** Only a room really playing from this phone's speaker is Live. The iPhone app plays its sound natively, and says how that goes. */
const sounding = computed<Heard | 'muted' | 'blocked'>(() => {
  const native = viewer.nativeStatus.value
  const arrives: Heard = !viewer.nativeAudio ? heard.value : native?.state === 'connected' && !native.alerting ? 'live' : 'none'
  if (arrives === 'silent') return 'silent'
  if (!viewer.muted.value && (viewer.audioBlocked.value || alarmBlocked.value)) return 'blocked'
  if (arrives === 'none') return 'none'
  // The iPad says something of its own has stopped, or waits for a tap: what came last proves nothing.
  if (arrives === 'live' && ['ask', 'blocked', 'failed'].includes(viewer.nurseryCapture.value ?? '')) return 'unknown'
  return viewer.muted.value ? 'muted' : arrives
})
/** This room was heard since it was opened: what is missing now is lost, not still to come. */
const heardBefore = ref(false)
watch([() => viewer.nurseryId.value, () => (viewer.nativeAudio ? sounding.value : heard.value)], ([id, now], [before]) => {
  if (id !== before) heardBefore.value = false
  if (now === 'live' || now === 'muted') heardBefore.value = true
}, { flush: 'sync' })
const soundBlocked = computed(() => viewer.audioBlocked.value && !viewer.muted.value)
const mustTap = computed(() => !viewer.nativeAudio && viewer.state.value !== 'error' && viewer.state.value !== 'disabled' && (soundBlocked.value || alarmBlocked.value))
// Straight from the tap, while the browser still counts it as one.
const tapToListen = (): void => {
  roomAlarm.value?.unlock()
  void viewer.enableAudio().catch(() => undefined)
}
// Another room, perhaps one that is off: its alarm waits for its own sound.
watch(viewer.nurseryId, () => { heard.value = 'none'; if (!viewer.homeStreaming.value) alarmOn.value = false })
watch([viewer.homeStreaming, viewer.state, viewer.soundAvailable, viewer.audioBlocked, viewer.muted], ([home, state, sound, blocked, muted]) => {
  if (state === 'disabled') alarmOn.value = false
  else if (!viewer.nativeAudio && (home || (state === 'connected' && sound && (!blocked || muted)))) alarmOn.value = true
})
// Two rooms at once. Each then has a connection of its own, and `viewer`, which
// watches one room, has none.
const nurseries = useNurseries()
const twoRooms = useTwoRooms()
const twoRoomsView = ref<InstanceType<typeof TwoRooms> | null>(null)
const roomCount = computed(() => nurseries.list.value?.nurseries.length ?? 0)
const canSeeTwo = computed(() => twoRoomsAvailable() && roomCount.value > 1)
const seeTwo = (): void => {
  const credential = viewer.credential.value
  const list = nurseries.list.value?.nurseries
  // Let go of this room first: a phone can be in each room only once.
  if (credential && list && twoRooms.start(credential.deviceId, viewer.nurseryId.value, list)) viewer.disconnect()
}
const seeOne = async (nursery: NurseryChoice): Promise<void> => {
  const credential = viewer.credential.value
  if (!credential) return
  twoRooms.stop(credential.deviceId)
  // Straight from the tap, so sound stays on. The two rooms are gone from the
  // page, and their connections closed, before this one gets its token.
  await viewer.switchNursery(nursery)
}
const replaceRoom = (id: string, next: NurseryChoice): void => {
  if (viewer.credential.value) twoRooms.replace(viewer.credential.value.deviceId, id, next)
}
// The family removed this phone: the single view explains it and offers another family.
const twoRoomsRefused = async (): Promise<void> => {
  twoRooms.forget()
  await nextTick()
  await viewer.connect()
}

const defaultDeviceName = (): string => {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent
  if (/iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) return 'Parent iPad'
  if (/iPhone/.test(agent)) return 'Parent iPhone'
  if (/Android/.test(agent)) return 'Parent phone'
  if (/Macintosh/.test(agent)) return 'Parent Mac'
  return 'Parent device'
}
const deviceName = ref(defaultDeviceName())
const fingerprint = ref<string | null>(null)
// The nursery approved and the credential is being saved: too late to cancel.
const approving = ref(false)
const showFamily = ref(false)
// Set when this page was opened from an invitation link or QR code.
const linkInvite = ref<string | null>(null)
// Which nursery that invitation says it is from. Null from an older nursery.
const invitedBy = ref<string | null>(null)
/** Just approved: says which nursery, for a moment. */
const justLinked = ref(false)
const LINKED_MS = 8000
let linkedTimer: ReturnType<typeof setTimeout> | null = null
// Set when it was opened from the code a new nursery device shows.
const confirmingLeave = ref(false)
const leaveError = ref<string | null>(null)
const familyRooms = useFamilyRooms()
const askToLeave = (): void => {
  confirmingLeave.value = true
  void familyRooms.load()
}
let scannerControls: IScannerControls | null = null
let pairingPoll: PairingPoll | null = null
// Bumped whenever a pairing attempt is abandoned (leave, unmount) so a redeem
// still in flight cannot start polling afterwards.
let pairingAttempt = 0

const cancelPairing = (): void => {
  pairingAttempt += 1
  pairingPoll?.cancel()
  pairingPoll = null
}

// A link never starts adding a nursery: whoever sent it may not be in the room.
const CLAIM_BY_SCANNING = "That link adds a nursery device to a family, and only works by scanning. If the device is in front of you, open this on an owner's or admin's phone, tap •••, then Add a nursery. If someone sent you the link, ignore it."

const credentialRole = computed(() => viewer.credential.value?.role ?? null)

// A link to a nursery, opened on a phone that is in a family. It is never used
// here: linking would take the phone's other rooms away. Not once the family
// has removed this phone, which then has nothing to lose.
/** Approved, but another tab had linked this phone by then. */
const linkedTooLate = ref(false)
/** Leaving found that another tab had moved this phone to another family. */
const movedElsewhere = ref(false)
const refusesLink = computed(() => Boolean(viewer.credential.value) && !pairing.value && !confirmingLeave.value &&
  viewer.error.value !== viewer.accessRemovedMessage && (linkInvite.value !== null || linkedTooLate.value || movedElsewhere.value))
watch(refusesLink, refuses => { if (refuses) void familyRooms.load() })
const dismissLink = (): void => {
  linkInvite.value = null
  invitedBy.value = null
  linkedTooLate.value = false
  movedElsewhere.value = false
}
const addInstead = (): void => {
  dismissLink()
  addNurseryWanted.value = true
}
const closeAdding = (): void => { addNurseryWanted.value = false }
watch(addNurseryWanted, wanted => { if (wanted) showFamily.value = false })

// A browser stops the picture and sound when the screen turns off, so keep it
// on. Not in the iPhone app: its sound and alarm go on with the phone locked.
const keepScreenOn = computed(() => Boolean(viewer.credential.value) && credentialRole.value !== 'monitor' &&
  !viewer.nativeAudio && viewer.error.value !== viewer.accessRemovedMessage)
const wakeLock = useWakeLock(keepScreenOn)
// The Android app's own way, as on the night light page.
const keepAwake = Capacitor.getPlatform() === 'android' ? useKeepAwake(keepScreenOn) : null
// Not at once: being granted takes a moment, also on coming back to the page.
const screenMaySleep = ref(false)
let sleepTimer: ReturnType<typeof setTimeout> | null = null
watch(() => keepScreenOn.value && !keepAwake?.supported && !wakeLock.held.value, unheld => {
  if (sleepTimer) clearTimeout(sleepTimer)
  sleepTimer = null
  if (unheld) sleepTimer = setTimeout(() => { screenMaySleep.value = true }, 2_000)
  else screenMaySleep.value = false
}, { immediate: true })
onBeforeUnmount(() => { if (sleepTimer) clearTimeout(sleepTimer) })
/** Not once there is no room left to ring for: it would lie over what to do then. */
const ringOffered = computed(() => !viewer.nurseryUnavailable.value && viewer.error.value !== viewer.accessRemovedMessage &&
  (!viewer.nativeAudio || viewer.nativeStatus.value?.lostSoundRing !== undefined))
// Refused before (Low Power Mode, say), but perhaps not now.
const retryScreen = (): void => { if (screenMaySleep.value) void wakeLock.acquire() }

// What is on screen is old, or never came although the camera is connected.
const pictureStuck = computed(() => viewer.state.value === 'connected' && ['frozen', 'missing'].includes(viewer.picture.value))
/** What the top line says of a room that is heard, but sends no picture. Null while it isn't heard either. */
const soundOnly = computed(() => {
  const native = viewer.nativeStatus.value
  // The iPhone app may still play another room, or be connected to an empty one.
  if (viewer.nativeAudio && (!native?.nurseryPresent || (native.nurseryId && native.nurseryId !== viewer.nurseryId.value))) return null
  if (sounding.value === 'live') return 'Sound only, no picture'
  return sounding.value === 'muted' && (viewer.nativeAudio || heard.value === 'live') ? 'Muted, no picture' : null
})
const statusLabel = computed(() => {
  if (viewer.nurseryUnavailable.value) return 'Not monitoring'
  if (viewer.state.value === 'connected' && !viewer.videoAvailable.value) return soundOnly.value ?? 'Connected · waiting for nursery camera'
  if (viewer.state.value === 'connected' && viewer.picture.value === 'waiting') return 'Connected · waiting for picture'
  if (viewer.state.value === 'connected' && viewer.picture.value === 'unchecked') return 'Connected · picture not checked'
  if (pictureStuck.value) return viewer.picture.value === 'frozen' ? 'Picture frozen' : 'No picture'
  if (viewer.state.value === 'connected' && sounding.value !== 'live') {
    return {
      silent: 'Microphone is silent', unknown: 'Connected · microphone not checked', none: heardBefore.value || viewer.nativeStatus.value?.alerting ? 'Connected · no sound' : 'Connected · no sound yet',
      muted: 'Muted', blocked: 'No sound yet'
    }[sounding.value]
  }
  return viewer.state.value === 'connected' ? 'Live' : viewer.state.value
})

const waitingReason = useNoPictureReason(viewer, {
  // Through LiveKit, a browser with one room on screen only knows whether there is a sound track.
  arriving: computed(() => viewer.nativeAudio
    ? viewer.nativeStatus.value?.nurseryPresent === true
    : alarmOn.value ? heard.value === 'live' || heard.value === 'unknown' : viewer.soundAvailable.value),
  lost: computed(() => viewer.nativeStatus.value?.alerting === true)
})
// A picture without sound looks fine at a glance, so it is said out loud. The
// microphone opens just after the camera: give it a moment first.
const NO_SOUND_MS = 5000
/** A track may be here with nothing in it. */
const nothingHeard = computed(() => heard.value === 'none' || heard.value === 'silent')
const silent = computed(() => viewer.state.value === 'connected' && viewer.videoAvailable.value &&
  (Boolean(viewer.nurseryCapture.value) || (!viewer.nativeAudio && (!viewer.soundAvailable.value || nothingHeard.value))))
const noSound = ref(false)
let silentTimer: ReturnType<typeof setTimeout> | null = null
watch([silent, () => viewer.nurseryId.value], ([isSilent]) => {
  if (silentTimer) clearTimeout(silentTimer)
  noSound.value = false
  silentTimer = isSilent ? setTimeout(() => { noSound.value = true }, NO_SOUND_MS) : null
}, { immediate: true })
/** Not merely sent: a room on the home Wi-Fi has a sound track even while its microphone is off. */
const soundArrives = computed(() => viewer.nativeAudio
  ? viewer.nativeStatus.value?.state === 'connected' && !viewer.nativeStatus.value.alerting
  : viewer.soundAvailable.value && (alarmOn.value ? heard.value === 'live' : !nothingHeard.value))
const soundNotice = computed(() => {
  if (!noSound.value) return nativeAudioNotice.value
  const name = viewer.nurseryName.value ?? 'the nursery'
  const said = viewer.nurseryCapture.value
  // The one thing to do about it, so it comes before what is missing until then.
  if (said === 'ask') return `${name} needs someone to tap Allow${soundArrives.value ? '' : '. No sound until then.'}`
  // Known to be only the camera, and a sound track is here. No promise that it
  // is heard: the browser may block it, or LiveKit may have just died.
  if (soundArrives.value) {
    if (said === 'camera-blocked') return `${name}: the camera is blocked.`
    if (said === 'camera') return `${name}: the camera stopped.`
    if (alarmOn.value && said === 'blocked') return `${name} needs camera permission.`
  }
  if (!viewer.nativeAudio && (heard.value === 'none' || heard.value === 'silent')) return `No sound from ${name}`
  // The nursery says one of them has stopped, but not which: a frozen picture
  // and a silent track both still arrive here.
  return viewer.nativeAudio || viewer.soundAvailable.value ? `${name}: camera or microphone stopped. You may hear nothing.` : `No sound from ${name}`
})
// iOS plays nursery audio natively; surface its state next to the video's.
const nativeAudioNotice = computed(() => {
  const status = viewer.nativeStatus.value
  // Each of two rooms says this for itself.
  if (!viewer.nativeAudio || !status || viewer.state.value === 'error' || twoRooms.rooms.value) return null
  const room = viewer.severalNurseries.value ? viewer.nurseryName.value : null
  // Should never last: the sound and the picture are from different rooms.
  if (room && status.nurseryId && status.nurseryId !== viewer.nurseryId.value) return `Audio is from ${status.nurseryName ?? 'another room'}`
  if (status.alerting) return room ? `${room}: audio lost` : 'Nursery audio lost'
  if (viewer.nativeError.value) return 'Audio unavailable'
  if (status.state === 'stopped') return 'Audio stopped'
  if (status.state === 'paused') return 'Audio paused: Background sound is off'
  if (status.state !== 'connected') return 'Audio reconnecting'
  return null
})
// iOS: with notifications off, a drop or a stopped monitor can't reach a
// locked phone. Say so while it can still be fixed. Not once native audio has
// stopped: nothing is listening to warn about, and the setting is only
// re-read while it runs.
const notifications = computed(() => notificationsHere(viewer.nativeStatus.value))
const { alertsNobody } = useLostSoundRing()
const notificationsOffNotice = computed(() =>
  // The ring's switch says it then, and more.
  !(ringOffered.value && alertsNobody(notifications.value)) &&
  viewer.nativeAudio && viewer.state.value !== 'error' && viewer.nativeStatus.value?.state !== 'stopped' &&
  viewer.nativeStatus.value?.notificationsAllowed === false
    ? NOTIFICATIONS_OFF
    : null
)

const localNetworkOff = computed(() =>
  viewer.nativeAudio && viewer.state.value !== 'error' && viewer.nativeStatus.value?.localNetworkBlocked === true)

const stopScan = (): void => {
  scannerControls?.stop()
  scannerControls = null
  scanning.value = false
}

const submitInvite = async (payload: string): Promise<void> => {
  // A double tap, or the scanner reporting the same QR twice before it stops,
  // must not redeem the invitation twice.
  if (pairing.value) return
  // An invitation sent from a parent's phone: the join screen handles those.
  const remote = parseJoinPayload(payload)
  if (remote) {
    stopScan()
    offerJoinInvite(remote)
    await navigateTo('/join/')
    return
  }
  const invite = parsePairingPayload(payload)
  if (!invite) {
    pairingError.value = 'That is not a RiseLight family invitation.'
    return
  }
  stopScan()
  // It says which nursery it is from: ask before linking, by name.
  const name = nurseryNameIn(payload)
  if (name) {
    invitedBy.value = name
    linkInvite.value = invite
    pairingError.value = null
    return
  }
  cancelPairing()
  const attempt = pairingAttempt
  pairing.value = true
  pairingError.value = null
  const secret = randomSecret()
  try {
    // Another tab may have linked this phone since: find out before the invitation is spent.
    const taken = await useMonitorCredential().recheck()
    if (attempt !== pairingAttempt) return
    if (taken) {
      linkInvite.value = invite
      pairing.value = false
      await openRooms()
      return
    }
    const response = await redeemPairingInvite(invite, deviceName.value, secret)
    if (attempt !== pairingAttempt) return
    fingerprint.value = response.fingerprint
    pairingPoll = createPairingPoll({
      getStatus: () => getPairingStatus(response.requestId, secret),
      onApproved: async (credential, stillWanted) => {
        approving.value = true
        try {
          await viewer.saveCredential(credential)
        } finally {
          approving.value = false
        }
        // Left the page while the credential was saving: keep it, but don't
        // open a connection nobody is watching.
        if (!stillWanted()) return
        linkInvite.value = null
        pairing.value = false
        fingerprint.value = null
        justLinked.value = true
        linkedTimer = setTimeout(() => { justLinked.value = false }, LINKED_MS)
        await viewer.connect()
      },
      onRejected: () => {
        pairing.value = false
        pairingError.value = 'The family invitation was rejected.'
      },
      onTimeout: () => {
        pairing.value = false
        fingerprint.value = null
        pairingError.value = 'The nursery did not answer in time. Ask for a new invitation and try again.'
      },
      onError: handlePairingError
    })
    pairingPoll.start()
  } catch (cause) {
    if (attempt === pairingAttempt) handlePairingError(cause)
  }
}

// Gives up on the request in progress (a wrong invitation, or a nursery that
// isn't answering) so another invitation can be used. An invitation link is
// single-use and already redeemed, so its Join button goes too.
const startOver = (): void => {
  cancelPairing()
  pairing.value = false
  fingerprint.value = null
  pairingError.value = null
  linkInvite.value = null
  invitedBy.value = null
}

const handlePairingError = (cause: unknown): void => {
  pairing.value = false
  if (cause instanceof AlreadyInFamilyError) {
    startOver()
    linkedTooLate.value = true
    void openRooms()
    return
  }
  pairingError.value = cause instanceof Error ? cause.message : 'Pairing failed'
}

const startScan = async (): Promise<void> => {
  pairingError.value = null
  scanning.value = true
  await nextTick()
  if (!scanVideo.value) return
  try {
    const reader = new BrowserQRCodeReader(undefined, { delayBetweenScanAttempts: 250 })
    scannerControls = await reader.decodeFromVideoDevice(undefined, scanVideo.value, result => {
      if (result) void submitInvite(result.getText())
    })
  } catch (cause) {
    handlePairingError(cause)
    stopScan()
  }
}

const leaveFamily = async (): Promise<void> => {
  stopScan()
  cancelPairing()
  leaveError.value = null
  try {
    await viewer.leave()
  } catch (cause) {
    if (cause instanceof AlreadyInFamilyError) {
      // Another tab had moved this phone: that family is shown now, and kept.
      family.forget()
      familyInvites.forget()
      confirmingLeave.value = false
      showFamily.value = false
      addNurseryWanted.value = false
      movedElsewhere.value = true
      await openRooms()
      return
    }
    // The stored secret could not be removed, so this device is still in the
    // family. Say so where the user asked to leave, for another try.
    leaveError.value = 'Could not leave this family. Try again.'
    // Leaving stopped native sound for every room. `viewer` sees to its own;
    // two rooms on screen each have to start theirs again.
    if (viewer.nativeAudio) twoRoomsView.value?.listenAgain()
    return
  }
  twoRooms.forget()
  family.forget()
  familyInvites.forget()
  confirmingLeave.value = false
  // A link that was waiting for this can be used now; it asks first, by name.
  linkedTooLate.value = false
  movedElsewhere.value = false
  addNurseryWanted.value = false
  pairingError.value = null
  pairing.value = false
  fingerprint.value = null
  inviteText.value = ''
  showFamily.value = false
}

const toggleFamily = async (): Promise<void> => {
  showFamily.value = !showFamily.value
  if (showFamily.value) await family.refresh()
}

const openRooms = async (): Promise<void> => {
  if (!viewer.credential.value || viewer.credential.value.role === 'monitor') return
  if (!twoRooms.restore(viewer.credential.value.deviceId)) await viewer.connect()
}

onMounted(async () => {
  const url = new URL(window.location.href)
  const invited = url.searchParams.get('invite')
  if (invited) {
    // Keep the one-time code out of browser history and screenshots of the URL.
    invitedBy.value = nurseryNameIn(url.href)
    url.searchParams.delete('invite')
    url.hash = ''
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
    linkInvite.value = parsePairingPayload(invited)
    if (!linkInvite.value) pairingError.value = 'That invitation link is incomplete. Ask for a new one.'
  }
  if (url.searchParams.has('claim')) {
    pairingError.value = CLAIM_BY_SCANNING
    url.searchParams.delete('claim')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  }
  await viewer.loadCredential()
  // Waiting to be approved into a family: back to that screen.
  if (!viewer.credential.value && !invited && await usePendingJoin().load()) {
    await navigateTo('/join/', { replace: true })
    return
  }
  await openRooms()
})
onBeforeUnmount(() => {
  addNurseryWanted.value = false
  stopScan()
  cancelPairing()
  if (silentTimer) clearTimeout(silentTimer)
  if (linkedTimer) clearTimeout(linkedTimer)
})
</script>

<template>
  <main class="monitor-page" @click="retryScreen">
    <template v-if="!viewer.credentialReady.value">
      <div class="monitor-card">Loading secure access…</div>
    </template>

    <template v-else-if="credentialRole === 'monitor'">
      <div class="monitor-card text-center">
        <h1 class="text-2xl font-semibold mb-3">This is the nursery device</h1>
        <p class="text-white/70 mb-6">Watch from a different device, such as your phone.</p>
        <NuxtLink to="/" class="control-button inline-block">Back to RiseLight</NuxtLink>
      </div>
    </template>

    <template v-else-if="!viewer.credential.value">
      <div class="monitor-card pairing-card">
        <h1 class="text-2xl font-semibold mb-2 break-words">{{ linkInvite ? invitedBy ? `Link to ${invitedBy}?` : 'Watch the nursery' : 'Join family monitor' }}</h1>
        <p class="text-sm text-white/65 mb-5">
          {{ linkInvite
            ? invitedBy
              ? 'Check that this is the name on the nursery screen in front of you. Then approve this device there.'
              : 'Name this device, then approve it on the nursery screen.'
            : 'The nursery or family owner must create and approve a one-time invitation.' }}
        </p>

        <label class="block text-sm mb-2" for="device-name">Name this device</label>
        <input id="device-name" v-model="deviceName" maxlength="40" class="monitor-input mb-4" autocomplete="off">

        <button v-if="linkInvite && !pairing" class="control-button w-full" :disabled="pairing" @click="submitInvite(linkInvite)">{{ invitedBy ? `Link to ${invitedBy}` : 'Join' }}</button>
        <button v-if="linkInvite && invitedBy && !pairing" class="block mx-auto mt-3 min-h-[44px] text-sm text-blue-300" @click="startOver">Not this one</button>

        <template v-if="!linkInvite">
        <video v-if="scanning" ref="scanVideo" class="scan-preview" muted playsinline aria-label="QR scanner preview" />
        <button v-if="!scanning" class="control-button w-full" @click="startScan">Scan invitation QR</button>
        <button v-else class="control-button w-full mt-3" @click="stopScan">Stop scanning</button>

        <details class="mt-5 text-sm text-white/60">
          <summary>Enter invitation manually</summary>
          <textarea v-model="inviteText" class="monitor-input mt-3 h-20" aria-label="Invitation code" />
          <button class="control-button w-full mt-2" :disabled="pairing" @click="submitInvite(inviteText)">Request access</button>
        </details>
        <NuxtLink to="/join/" class="block mt-5 text-sm text-blue-300">I have an invitation code</NuxtLink>
        </template>

        <div v-if="pairing" class="mt-5 rounded-xl bg-white/10 p-4 text-center" role="status">
          <p class="text-sm text-white/70">{{ invitedBy ? `Approve on ${invitedBy} if it shows this same code:` : 'Confirm this fingerprint on the approving device:' }}</p>
          <p class="font-mono text-3xl tracking-widest mt-2">{{ fingerprint }}</p>
          <button v-if="!approving" class="monitor-round-button mt-4" @click="startOver">Cancel</button>
        </div>
        <p v-if="pairingError" class="text-red-300 text-sm mt-4" role="alert">{{ pairingError }}</p>
      </div>
    </template>

    <template v-else>
      <!-- Night view curves (see useNightView): drop the noise floor, then gamma. -->
      <svg class="night-view-filters" aria-hidden="true" focusable="false">
        <filter v-for="curve in nightViewFilters" :id="curve.id" :key="curve.id" color-interpolation-filters="sRGB">
          <feColorMatrix type="saturate" :values="String(curve.saturation)" />
          <feComponentTransfer>
            <feFuncR type="linear" :slope="curve.slope" :intercept="curve.intercept" />
            <feFuncG type="linear" :slope="curve.slope" :intercept="curve.intercept" />
            <feFuncB type="linear" :slope="curve.slope" :intercept="curve.intercept" />
          </feComponentTransfer>
          <feComponentTransfer>
            <feFuncR type="gamma" amplitude="1" :exponent="curve.exponent" offset="0" />
            <feFuncG type="gamma" amplitude="1" :exponent="curve.exponent" offset="0" />
            <feFuncB type="gamma" amplitude="1" :exponent="curve.exponent" offset="0" />
          </feComponentTransfer>
        </filter>
      </svg>
      <TwoRooms
        ref="twoRoomsView"
        v-if="twoRooms.rooms.value"
        :credential="viewer.credential.value"
        :rooms="twoRooms.rooms.value"
        :boost="viewer.listenBoost.value"
        :native-audio="viewer.nativeAudio"
        :background-sound="viewer.backgroundSound.value"
        :picture-filter="nightView.filter.value"
        :screen-may-sleep="screenMaySleep"
        @replace="replaceRoom"
        @single="seeOne"
        @refused="twoRoomsRefused"
      >
        <button @click="viewer.setListenBoost(nextListenBoost(viewer.listenBoost.value))">Volume: {{ listenBoostLabel }}</button>
        <button :aria-pressed="nightView.enabled.value" @click="nightView.cycle">Night view: {{ nightView.label.value }}</button>
        <button v-if="viewer.nativeAudio" :aria-pressed="viewer.backgroundSound.value" @click="viewer.setBackgroundSound(!viewer.backgroundSound.value)">
          Background sound: {{ viewer.backgroundSound.value ? 'On' : 'Off' }}
        </button>
      </TwoRooms>
      <template v-else>
      <video :ref="element => { video = element as HTMLVideoElement | null; viewer.setVideoElement(video) }" class="monitor-video" :class="{ 'monitor-video--stuck': pictureStuck }" :style="{ filter: nightView.filter.value }" autoplay playsinline muted />
      <audio :ref="element => { audio = element as HTMLAudioElement | null; viewer.setAudioElement(audio) }" autoplay />

      </template>

      <p v-if="pairingError === CLAIM_BY_SCANNING" class="monitor-claim-notice" role="alert">
        {{ pairingError }} <button class="underline" @click="pairingError = null">Dismiss</button>
      </p>

      <!-- Everything over the one picture, one under the other, so that no text covers another. What doesn't fit scrolls. -->
      <div :class="{ 'monitor-view': !twoRooms.rooms.value }">
        <header class="monitor-toolbar" :class="{ 'monitor-toolbar--over': twoRooms.rooms.value }">
          <NuxtLink to="/" class="monitor-icon-button" aria-label="Back to RiseLight">‹</NuxtLink>
          <span v-if="!twoRooms.rooms.value" class="rounded-full bg-black/55 px-3 py-1.5 text-sm capitalize">{{ statusLabel }}</span>
          <span class="flex items-center gap-2">
            <button class="rounded-full bg-black/55 px-3 py-1.5 text-sm" @click="askToLeave">Leave this family</button>
            <button class="monitor-icon-button relative" aria-label="Family access" @click="toggleFamily">
              •••
              <span v-if="familyInvites.waitingCount.value" class="monitor-badge" role="status" :aria-label="`${familyInvites.waitingCount.value} waiting for approval`">{{ familyInvites.waitingCount.value }}</span>
            </button>
          </span>
        </header>
        <div v-if="!twoRooms.rooms.value" class="monitor-body">
          <NurserySwitcher
            :credential="viewer.credential.value"
            :current-id="viewer.nurseryId.value"
            :state="viewer.state.value"
            :video-available="viewer.videoAvailable.value"
            :picture="viewer.picture.value"
            :unavailable="viewer.nurseryUnavailable.value"
            :sound="sounding"
            @switch="viewer.switchNursery"
          />
          <p v-if="justLinked && viewer.nurseryName.value" class="monitor-room monitor-room--linked" role="status">Linked to {{ viewer.nurseryName.value }}</p>
          <p v-else-if="!viewer.severalNurseries.value && viewer.videoAvailable.value && viewer.nurseryName.value" class="monitor-room" data-testid="room-name">{{ viewer.nurseryName.value }}</p>
          <p v-if="soundNotice" class="monitor-audio-notice" :role="noSound ? 'alert' : 'status'">{{ soundNotice }}</p>
          <div class="monitor-middle">
            <div v-if="!viewer.videoAvailable.value" class="monitor-empty">
              <div v-if="!viewer.nurseryUnavailable.value" class="pulse-ring" />
              <p v-if="viewer.nurseryName.value && !viewer.nurseryRemoved.value && !waitingReason" class="mt-5 -mb-4 max-w-full truncate px-6 text-lg font-semibold">{{ viewer.nurseryName.value }}</p>
              <template v-if="waitingReason">
                <p class="mt-5 max-w-sm px-6 text-center text-xl font-semibold text-amber-300 break-words" role="alert">{{ waitingReason.title }}</p>
                <p class="mt-2 max-w-sm px-6 text-center">{{ waitingReason.detail }}</p>
              </template>
              <p v-else class="mt-5 capitalize">{{ statusLabel }}</p>
              <p v-if="viewer.error.value" class="max-w-sm px-6 text-center text-sm text-red-300 mt-2" role="alert">{{ viewer.error.value }}</p>
              <button v-if="viewer.error.value === viewer.accessRemovedMessage" class="monitor-round-button monitor-round-button--primary mt-4" @click="leaveFamily">Join a different family</button>
              <p v-if="leaveError && !confirmingLeave" class="text-red-300 text-sm mt-3" role="alert">{{ leaveError }}</p>
            </div>
            <TapToListen v-if="mustTap" :sound="!viewer.muted.value" :alarm="alarmBlocked" @tap="tapToListen" />
          </div>
          <RoomAlarm v-if="alarmOn || watchesSound" :key="viewer.nurseryId.value ?? ''" ref="roomAlarm" :viewer="viewer" :on="alarmOn" @sound="value => { heard = value }" @blocked="value => { alarmBlocked = value }" />
          <LostSoundRing v-if="ringOffered" :in-app="viewer.nativeAudio" :notifications="notifications" />
          <footer class="monitor-controls">
            <p v-if="notificationsOffNotice" class="monitor-hint monitor-hint--warning" role="status">{{ notificationsOffNotice }}</p>
            <p v-if="localNetworkOff" class="monitor-hint" role="status">{{ LOCAL_NETWORK_OFF }}</p>
            <p v-if="viewer.nativeAudio" class="monitor-hint">On: keeps playing when you leave the app or lock your phone, alongside other apps. Off: plays only while RiseLight is open.</p>
            <button class="monitor-round-button" :aria-pressed="viewer.muted.value" @click="viewer.setMuted(!viewer.muted.value)">
              {{ viewer.muted.value ? 'Unmute' : 'Mute' }}
            </button>
            <button class="monitor-round-button" @click="viewer.setListenBoost(nextListenBoost(viewer.listenBoost.value))">Volume: {{ listenBoostLabel }}</button>
            <button class="monitor-round-button" :aria-pressed="nightView.enabled.value" @click="nightView.cycle">Night view: {{ nightView.label.value }}</button>
            <button
              v-if="viewer.nativeAudio"
              class="monitor-round-button"
              :aria-pressed="viewer.backgroundSound.value"
              @click="viewer.setBackgroundSound(!viewer.backgroundSound.value)"
            >
              Background sound: {{ viewer.backgroundSound.value ? 'On' : 'Off' }}
            </button>
            <p v-if="screenMaySleep" class="monitor-hint monitor-hint--warning" role="status">This phone may turn its screen off by itself. The room is watched only while this page is open on your screen.</p>
            <button v-if="pictureStuck" class="monitor-round-button monitor-round-button--primary" @click="viewer.resumePicture">Restart picture</button>
            <button v-if="viewer.nativeAudioStopped.value" class="monitor-round-button monitor-round-button--primary" @click="viewer.enableAudio">Listen</button>
            <button v-if="canSeeTwo" class="monitor-round-button" @click="seeTwo">{{ roomCount > 2 ? 'See two rooms' : 'See both rooms' }}</button>
            <button class="monitor-round-button" @click="video?.requestFullscreen?.()">Full screen</button>
          </footer>
        </div>
      </div>

      <div v-if="confirmingLeave" class="monitor-leave" role="group" aria-label="Leave this family">
        <div class="monitor-leave__text" tabindex="0">
          <p class="font-medium">Leave this family?</p>
          <p class="text-sm mt-1 break-words" role="status">This phone will {{ familyRooms.lost.value }}. To watch again, it has to be invited again.</p>
        </div>
        <div class="flex gap-2 mt-3">
          <button class="monitor-round-button monitor-round-button--primary flex-1" @click="leaveFamily">Leave</button>
          <button class="monitor-round-button flex-1" @click="confirmingLeave = false; leaveError = null">Cancel</button>
        </div>
        <p v-if="leaveError" class="text-red-300 text-sm mt-3" role="alert">{{ leaveError }}</p>
      </div>

      <div v-if="refusesLink" class="monitor-leave" role="group" aria-labelledby="link-refused" data-testid="link-refused">
        <div class="monitor-leave__text" tabindex="0">
          <p id="link-refused" class="font-medium" role="alert">{{ movedElsewhere ? 'You’re in another family now' : 'You’re already in a family' }}</p>
          <p v-if="movedElsewhere" class="text-sm mt-1">Another tab moved this phone to the family shown here. You haven’t left it.</p>
          <p v-else-if="linkedTooLate" class="text-sm mt-1">Another tab linked this phone first, so it stays in that family. The nursery that just approved it still lists this phone.</p>
          <p v-else class="text-sm mt-1 break-words">The link hasn’t been used. To link to {{ invitedBy ?? 'that nursery' }}, this phone would have to leave your family, and would {{ familyRooms.lost.value }}.</p>
          <p v-if="!movedElsewhere && !familyRooms.canAdd.value" class="text-sm mt-2">To watch that iPad too, ask your family’s owner or an admin to add it.</p>
        </div>
        <button v-if="!movedElsewhere && familyRooms.canAdd.value" class="monitor-round-button monitor-round-button--primary w-full mt-3" @click="addInstead">Add this iPad to my family instead</button>
        <button class="monitor-round-button w-full mt-2" @click="dismissLink">{{ !movedElsewhere && familyRooms.canAdd.value ? 'Not now' : 'OK' }}</button>
      </div>

      <aside v-if="addNurseryWanted && familyRooms.canAdd.value" class="family-sheet" aria-label="Add a nursery" data-testid="add-instead">
        <div class="flex justify-between items-center mb-4">
          <h2 class="text-lg font-semibold">Add a nursery</h2>
          <button class="min-h-[44px] px-2" @click="closeAdding">Done</button>
        </div>
        <NurseryAdd :credential="viewer.credential.value" start-open @closed="closeAdding" />
      </aside>

      <aside v-if="showFamily" class="family-sheet">
        <div class="flex justify-between items-center mb-4">
          <h2 class="text-lg font-semibold">Family access</h2>
          <button @click="showFamily = false">Done</button>
        </div>
        <FamilyInvites @changed="family.refresh" />
        <h3 v-if="family.devices.value.length" class="text-sm font-medium mt-6">Who has access</h3>
        <FamilyPeople v-if="family.devices.value.length" class="mt-2" aria-label="Who has access" />
        <p v-if="family.error.value" class="text-red-300 text-sm mt-3" role="alert">{{ family.error.value }}</p>
        <NurseryManager v-if="credentialRole === 'owner'" :credential="viewer.credential.value" />
      </aside>
    </template>
  </main>
</template>

<style scoped>
.monitor-page { @apply fixed inset-0 bg-[#05070d] text-white overflow-hidden flex items-center justify-center; }
.monitor-card { @apply w-full max-w-md mx-5 rounded-2xl bg-white/10 p-6 shadow-2xl; }
.monitor-input { @apply w-full rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-white outline-none focus:border-blue-400; }
.scan-preview { @apply w-full rounded-xl bg-black aspect-square object-cover; }
.night-view-filters { position: absolute; width: 0; height: 0; overflow: hidden; }
.monitor-video { @apply absolute inset-0 w-full h-full object-contain bg-black; }
.monitor-video--stuck { opacity: .45; }
.monitor-empty { @apply relative z-[1] w-full flex flex-col items-center justify-center text-white/75; }
.pulse-ring { @apply w-16 h-16 rounded-full border-4 border-blue-400/50; animation: monitor-pulse 1.8s ease-in-out infinite; }
.monitor-view { @apply absolute inset-0 z-10 flex flex-col gap-2; padding-top: max(1rem, env(safe-area-inset-top)); }
.monitor-body { @apply flex flex-1 min-h-0 flex-col items-center gap-2 overflow-y-auto px-4; padding-bottom: max(1rem, env(safe-area-inset-bottom)); }
/* Above the darkening of TapToListen. As high as its words, in the order of the page. */
.monitor-toolbar { @apply relative z-[1]; }
.monitor-body > :deep(*) { @apply relative z-[1] order-none; flex: none; }
.monitor-body > .monitor-middle { @apply z-0 w-full flex flex-col items-center justify-center gap-3; flex: 1 0 auto; }
/* In sight wherever the rest is scrolled to. */
.monitor-body > :deep(.room-alarm) { @apply sticky z-[2]; top: 0; bottom: max(1rem, env(safe-area-inset-bottom)); }
.monitor-middle > .tap-to-listen { @apply static bg-transparent px-0; }
.monitor-middle > .tap-to-listen::before { content: ''; @apply fixed inset-0 -z-10 bg-black/55; }
.monitor-toolbar { @apply shrink-0 flex items-center justify-between gap-2 px-4; }
.monitor-toolbar.monitor-toolbar--over { @apply absolute left-0 right-0 z-10; top: max(1rem, env(safe-area-inset-top)); }
.monitor-controls { @apply flex w-full flex-wrap items-center justify-center gap-3; }
.monitor-hint { @apply order-first basis-full max-w-sm mx-auto rounded-xl bg-black/45 px-3 py-1.5 text-center text-xs text-white/80; }
.monitor-hint--warning { @apply bg-amber-600/85 text-white; }
.monitor-room { @apply max-w-[80vw] truncate rounded-full bg-black/55 px-4 py-1.5 text-sm font-semibold; }
.monitor-room--linked { @apply bg-green-700; }
.monitor-audio-notice { @apply max-w-md rounded-2xl bg-red-600/85 px-4 py-1.5 text-center text-sm; overflow-wrap: anywhere; }
.monitor-claim-notice { @apply absolute z-20 left-4 right-4 mx-auto max-w-sm rounded-2xl bg-[#111827] p-4 text-sm shadow-2xl; top: calc(max(1rem, env(safe-area-inset-top)) + 7.25rem); }
.monitor-icon-button { @apply w-11 h-11 rounded-full bg-black/55 flex items-center justify-center text-xl; }
.monitor-badge { @apply absolute -top-1 -right-1 min-w-[1.25rem] h-5 px-1 rounded-full bg-blue-600 text-xs font-semibold flex items-center justify-center; }
.monitor-round-button { @apply min-w-[5.5rem] h-12 rounded-full bg-black/65 px-4 text-sm; }
.monitor-round-button--primary { @apply bg-blue-600; }
.monitor-round-button[aria-pressed='true'] { @apply bg-white/25; }
.monitor-leave { @apply absolute z-20 left-4 right-4 mx-auto max-w-sm rounded-2xl bg-[#111827] p-4 shadow-2xl; top: calc(max(1rem, env(safe-area-inset-top)) + 3.5rem); }
/* Many long room names scroll; the buttons under them always stay on screen. */
.monitor-leave { @apply flex flex-col; max-height: calc(100% - 3.5rem - max(1rem, env(safe-area-inset-top)) - max(1rem, env(safe-area-inset-bottom))); }
.monitor-leave > * { flex-shrink: 0; }
.monitor-leave > .monitor-leave__text { @apply min-h-0 overflow-y-auto; flex-shrink: 1; }
.family-sheet { @apply absolute z-20 right-0 top-0 bottom-0 w-full max-w-sm bg-[#111827] p-5 overflow-y-auto shadow-2xl; padding-top: max(1.25rem, env(safe-area-inset-top)); }
@keyframes monitor-pulse { 0%, 100% { transform: scale(.85); opacity: .45; } 50% { transform: scale(1.1); opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .pulse-ring { animation: none; } }
/* A phone on its side: room for the words first. */
@media (orientation: landscape) and (max-height: 500px) {
  .monitor-view { @apply gap-1; padding-top: max(.5rem, env(safe-area-inset-top)); }
  .monitor-body { @apply gap-1; padding-left: max(1rem, env(safe-area-inset-left)); padding-right: max(1rem, env(safe-area-inset-right)); padding-bottom: max(.5rem, env(safe-area-inset-bottom)); }
  .monitor-toolbar { padding-left: max(1rem, env(safe-area-inset-left)); padding-right: max(1rem, env(safe-area-inset-right)); }
  .monitor-body > :deep(.room-alarm), .monitor-body > :deep(.room-alarm__note), .monitor-body > :deep(.room-alarm__back), .monitor-hint { @apply max-w-2xl py-1; }
  .monitor-empty > p { @apply mb-0 mt-0.5 max-w-2xl px-0 text-sm; }
  .monitor-controls { @apply gap-2; }
  .pulse-ring { @apply hidden; }
}
</style>

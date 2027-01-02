<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { refAutoReset } from '@vueuse/core'
import { Capacitor } from '@capacitor/core'
import { BrowserQRCodeReader, type IScannerControls } from '@zxing/browser'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
import { randomSecret, parsePairingPayload } from '../utils/monitorSecurity'
import { inLimit } from '../utils/inLimit'
import { getPairingStatus, MonitorApiError, redeemPairingInvite, signOutDevice } from '../utils/monitorApi'
import { canSignInHere } from '../composables/useAccountSignIn'
import { PROVIDER_LABEL } from '../utils/signIn'
import { createPairingPoll, type PairingPoll } from '../utils/pairingPoll'
import { useLostSoundRing } from '../composables/useLostSoundRing'
import { useLoudAlerts } from '../composables/useLoudAlerts'
import { useMonitorViewer } from '../composables/useMonitorViewer'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { isMadeUpName, nurseryNameIn } from '../utils/nurseryNames'
import { refreshAddress, stopLeftoverAlerts, useNoticesOffered } from '../composables/useNoticeSettings'
import { useNoPictureReason } from '../composables/useNoPictureReason'
import { useFamilyInvites, useFamilyInvitesPolling } from '../composables/useFamilyInvites'
import { useFamilyRooms } from '../composables/useFamilyRooms'
import { useMonitorCredential } from '../composables/useMonitorCredential'
import { usePendingJoin } from '../composables/usePendingJoin'
import { tappedRoom } from '../utils/roomNotice/tappedRoom'
import { addNurseryWanted, ipadCodeUnused, offerJoinInvite, reconnectIPad, roomToReconnect } from '../utils/joinInvite'
import type { DeviceCredential, MonitorConnectionState } from '../types/monitor'
import { scannerProblem } from '../utils/capturePermission'
import { readCode } from '../utils/riseLightCode'
import FamilyCode from '../components/family/FamilyCode.vue'
import FamilyInvites from '../components/family/FamilyInvites.vue'
import FamilyPeople from '../components/family/FamilyPeople.vue'
import AccountCard from '../components/family/AccountCard.vue'
import NewConnectionNotice from '../components/family/NewConnectionNotice.vue'
import NewDeviceNotice from '../components/family/NewDeviceNotice.vue'
import NotLinked from '../components/family/NotLinked.vue'
import SignedOut from '../components/family/SignedOut.vue'
import { useStartPage } from '../composables/useStartPage'
import { getBrowserStorage } from '../utils/safeStorage'
import { readOpensOn, writeOpensOn } from '../utils/startPage'
import { NIGHT_VIEW_CURVES, nightViewFilterId, useNightView } from '../composables/useNightView'
import { LOCKED_WORDS, lockedPhone } from '../utils/lockedPhone'
import { notificationsHere } from '../utils/nativeMonitorAudio'
import { loudLabel, OUT_OF_REACH, TALKS } from '../utils/roomStatus'
import NurserySwitcher from '../components/monitor/NurserySwitcher.vue'
import NoticeSettings from '../components/monitor/NoticeSettings.vue'
import NameRoom from '../components/monitor/NameRoom.vue'
import NurseryAdd from '../components/monitor/NurseryAdd.vue'
import NurseryManager from '../components/monitor/NurseryManager.vue'
import RoomAlarm from '../components/monitor/RoomAlarm.vue'
import ListeningLine from '../components/monitor/ListeningLine.vue'
import TapToListen from '../components/monitor/TapToListen.vue'
import TryAgain from '../components/monitor/TryAgain.vue'
import RoomControl from '../components/monitor/RoomControl.vue'
import PictureWindowRows from '../components/monitor/PictureWindowRows.vue'
import RoomPicture from '../components/monitor/RoomPicture.vue'
import RoomStrip from '../components/monitor/RoomStrip.vue'
import DimScreen from '../components/monitor/DimScreen.vue'
import SnapshotButton from '../components/monitor/SnapshotButton.vue'
import TalkButton from '../components/monitor/TalkButton.vue'
import TwoRooms from '../components/monitor/TwoRooms.vue'
import WatchNotices from '../components/monitor/WatchNotices.vue'
import WatchSheet from '../components/monitor/WatchSheet.vue'
import { CONFIRM_REFUSAL_MS, useNurseries, type NurseryChoice } from '../composables/useNurseries'
import { recordOpened } from '../composables/useSoundLosses'
import { twoRoomsAvailable, useTwoRooms } from '../composables/useTwoRooms'
import type { Heard } from '../composables/useRoomWatch'
import { useKeepAwake } from '../composables/useKeepAwake'
import { provideWatchPlaces } from '../composables/useWatchPlaces'
import { isDeaf } from '../utils/soundHold'
import { useWakeLock } from '../composables/useWakeLock'
import { useNotchSide } from '../composables/useNotchSide'

const { alerts, sheets, lostSoundOpen, opener, more, dimmed, snapshots } = provideWatchPlaces()
const viewer = useMonitorViewer()
const { isPhoneHere } = useStartPage()
const family = useMonitorFamily()
// Remote invites: the badge on the family button, and the sheet's contents.
const familyInvites = useFamilyInvites()
useFamilyInvitesPolling({ open: false })
const nightView = useNightView()
const nightViewFilters = (['on', 'strong'] as const).map(level => ({ id: nightViewFilterId(level), ...NIGHT_VIEW_CURVES[level] }))
const audio = ref<HTMLAudioElement | null>(null)
const scanVideo = ref<HTMLVideoElement | null>(null)
const scanning = ref(false)
const pairing = ref(false)
const pairingError = ref<string | null>(null)
const inviteText = ref('')
// A room's alarm (utils/roomAlarm.ts) starts at once over the home Wi-Fi, and on
// LiveKit as soon as its sound is or was here and may play, or is muted: then nothing
// else would ask for the tap it needs. It stays through every
// retry, until the parent stops watching. The iPhone app has its own.
const alarmOn = ref(false)
/** Nothing of a room is on, or about to be. */
const NOT_WATCHING: readonly MonitorConnectionState[] = ['disabled', 'error', 'away']
/** What RoomAlarm last said of the sound: a moving picture alone is not Live. */
const lastHeard = ref<Heard>('none')
/** It looks once a second; a track or connection that ends counts at once. */
const heard = computed<Heard>(() => viewer.state.value === 'connected' && viewer.soundAvailable.value ? lastHeard.value : 'none')
/** The alarm couldn't ring now. */
const alarmBlocked = ref(false)
const roomAlarm = ref<InstanceType<typeof RoomAlarm> | null>(null)
watch(alarmOn, on => { if (!on) alarmBlocked.value = false })
// From the moment the room is opened, through every retry, tapped or not.
const watchesSound = computed(() => !viewer.nativeAudio && !NOT_WATCHING.includes(viewer.state.value))
/** Counts the rooms opened. Learning which one the first is doesn't start its watch over. */
const visit = ref(0)
let known = false
watch(viewer.nurseryId, id => {
  if (known) visit.value++
  known ||= id !== null
}, { immediate: true })
/** Only a room really playing from this phone's speaker is Live. The iPhone app plays its sound natively, and says how that goes. */
const sounding = computed<Heard | 'muted' | 'blocked'>(() => {
  const native = viewer.nativeStatus.value
  const arrives: Heard = !viewer.nativeAudio ? heard.value : native?.state === 'connected' && native.nurseryPresent && !native.alerting ? 'live' : 'none'
  if (arrives === 'silent') return 'silent'
  if (!viewer.muted.value && (viewer.audioBlocked.value || alarmBlocked.value)) return 'blocked'
  if (arrives === 'none') return 'none'
  // The iPad says something of its own has stopped, or waits for a tap: what came last proves nothing.
  if (arrives === 'live' && ['ask', 'blocked', 'failed'].includes(viewer.nurseryCapture.value ?? '')) return 'unknown'
  return viewer.muted.value ? 'muted' : arrives
})
/** This room's sound was here since it was opened, played or not: what is missing now is lost, not still to come. */
const heardBefore = ref(false)
watch([() => viewer.nurseryId.value, () => (viewer.nativeAudio ? sounding.value : heard.value)], ([id, now], [before]) => {
  // What is heard at that moment is still the last room.
  if (id !== before) { heardBefore.value = false; return }
  if (now === 'live' || now === 'muted') heardBefore.value = true
}, { flush: 'sync' })
const soundBlocked = computed(() => viewer.audioBlocked.value && !viewer.muted.value)
const { ring: ringOn, quiet: noRing } = useLostSoundRing()
/** The ring is turned on here, and could not sound before a tap. */
const tapToRing = computed(() => alarmBlocked.value || (!viewer.nativeAudio && soundBlocked.value && !isDeaf(viewer.soundHold.value) && noRing.value === null))
const mayNotRing = computed(() => soundBlocked.value && isDeaf(viewer.soundHold.value) && noRing.value === null)
const mustTap = computed(() => !viewer.nativeAudio && !NOT_WATCHING.includes(viewer.state.value) && (soundBlocked.value || alarmBlocked.value))
// Straight from the tap, while the browser still counts it as one.
const tapToListen = (): void => {
  roomAlarm.value?.unlock()
  void viewer.enableAudio().catch(() => undefined)
}
// Another room, perhaps one that is off: its alarm waits for its own sound.
watch(viewer.nurseryId, () => { lastHeard.value = 'none'; if (!viewer.homeStreaming.value) alarmOn.value = false })
watch([viewer.homeStreaming, viewer.state, viewer.soundAvailable, viewer.audioBlocked, viewer.muted, heardBefore], ([home, state, sound, blocked, muted, before]) => {
  // Let go of, as for two rooms at once: nothing said before it counts when it is opened again.
  // Nor is anything lost in a room this phone never got to, which the page says.
  if (state === 'disabled' || state === 'away') { alarmOn.value = heardBefore.value = false; lastHeard.value = 'none' }
  else if (!viewer.nativeAudio && (home || ((before || (state === 'connected' && sound)) && (!blocked || muted)))) alarmOn.value = true
})
// For the list of lost sounds: from when this page has watched this room. Once,
// however often it connects again. Two rooms note their own (RoomTile).
let noted: string | null = null
/** Which room it is may only be known from our server's first answer. */
let watchingSince: number | null = null
let heardOrLeft = (): void => undefined
watch([viewer.nurseryId, viewer.state], ([room, state]) => {
  if (viewer.nativeAudio) return
  const watching = !NOT_WATCHING.includes(state)
  const watched = watching ? room : null
  if (!watching) watchingSince = null
  else if (!watchingSince || (noted && watched !== noted)) watchingSince = Date.now()
  if (watched === noted) return
  heardOrLeft()
  noted = watched
  heardOrLeft = watched ? recordOpened(watched, watchingSince ?? undefined) : () => undefined
}, { immediate: true })
watch(heard, now => { if (now === 'live' || now === 'unknown') heardOrLeft() }, { flush: 'sync' })
onBeforeUnmount(() => heardOrLeft())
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
  const on = viewer.videoAvailable.value || viewer.soundAvailable.value || viewer.nativeStatus.value?.nurseryPresent === true
  if (credential && list && twoRooms.start(credential.deviceId, viewer.nurseryId.value, list, on)) viewer.disconnect()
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
/** ••• and what it opens. */
const showMore = ref(false)
/** As it was when ••• was opened: a row that came or went under a finger would make it hit another. */
const crowded = ref<{ id: symbol; name: string }[]>([])
watch(showMore, open => { if (open) crowded.value = [...snapshots].filter(([, room]) => !room.fits).map(([id, { name }]) => ({ id, name })) })
/** Null once the row's room can't be saved, or is another one. */
const savable = ({ id, name }: { id: symbol; name: string }) => {
  const room = snapshots.get(id)
  return room?.fresh && room.name === name ? room : null
}
/** This person's account, once the list has said so. */
const signsInWith = computed(() => nurseries.list.value?.signsInWith ?? null)
const showFamily = ref<'rooms' | 'people' | 'account' | null>(null)
/** Alerts from rooms nobody watches: only where our server says this phone may choose them. */
const showNotices = ref(false)
const noticesOffered = useNoticesOffered(() => viewer.credential.value)
watch(noticesOffered, offers => { if (offers && viewer.credential.value) void refreshAddress(viewer.credential.value as DeviceCredential) }, { immediate: true })
const openNotices = (): void => {
  showMore.value = false
  showNotices.value = true
}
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
  showMore.value = false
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

// A link never starts adding an iPad: whoever sent it may not be in the room.
/** This page was opened from the code an iPad shows, with the phone's own camera or from a message. */
const openedClaim = ref(false)
/** Known not to be signed out, or no answer: there is no use in sending a signed-out phone to scan. */
const claimAccess = ref(false)
const checkClaimAccess = async (credential: DeviceCredential): Promise<void> => {
  while (openedClaim.value && viewer.error.value !== viewer.accessRemovedMessage) {
    const access = await nurseries.checkAccess(credential)
    // No answer says nothing against it, and the scanner checks again.
    if (access === 'allowed' || access === 'unknown') {
      claimAccess.value = true
      return
    }
    await new Promise(resolve => setTimeout(resolve, CONFIRM_REFUSAL_MS))
  }
}
/**
 * The same code on a phone that is in no family here. One that could also start
 * a family asks first: somebody who watches a room elsewhere would end up with two.
 */
const ipadCode = ref<'ask' | 'notLinked' | null>(null)
/** Somebody said this is their first room, also for the next code if this one has run out. */
const startsFamily = ref(false)
const codeRanOut = ref(false)
/** The same code is tried with the same secret, so a request whose answer got lost is found again. */
let lastTry: { invite: string; secret: string } | null = null
const inApp = Capacitor.isNativePlatform()
/** A first iPad that still has the name it gave itself. Nothing connects before this is answered, so no warning is behind it. */
const naming = ref<NurseryChoice | null>(null)
const NAME_CHECK_MS = 4_000
const roomToName = async (credential: DeviceCredential): Promise<NurseryChoice | null> => {
  if (credential.role !== 'owner') return null
  await Promise.race([nurseries.refreshNow(credential).catch(() => undefined), new Promise(resolve => setTimeout(resolve, NAME_CHECK_MS))])
  const known = nurseries.list.value
  const [room, another] = known?.nurseries ?? []
  return known?.canManage && room && !another && isMadeUpName(room.displayName) ? { id: room.id, displayName: room.displayName } : null
}
const enterFirst = async (): Promise<void> => {
  naming.value = null
  justLinked.value = true
  linkedTimer = setTimeout(() => { justLinked.value = false }, LINKED_MS)
  await viewer.connect()
}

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
const addNursery = (): void => {
  showMore.value = false
  addNurseryWanted.value = true
}
const closeAdding = (): void => { addNurseryWanted.value = false }
watch(addNurseryWanted, wanted => {
  if (wanted) showFamily.value = null
  else roomToReconnect.value = null
})
const scanInstead = (): void => {
  openedClaim.value = false
  addNurseryWanted.value = true
}
/** A room that has just got its iPad. */
const seeRoom = async (room: NurseryChoice): Promise<void> => {
  closeAdding()
  showFamily.value = null
  if (twoRooms.rooms.value) await seeOne(room)
  else await viewer.switchNursery(room)
}

// A browser stops the picture and sound when the screen turns off, so keep it
// on. Not in the iPhone app: its sound and alarm go on with the phone locked.
const keepScreenOn = computed(() => Boolean(viewer.credential.value) && credentialRole.value !== 'monitor' &&
  !viewer.nativeAudio && viewer.error.value !== viewer.accessRemovedMessage)
const wakeLock = useWakeLock(keepScreenOn)
const notch = useNotchSide()
// The apps' own way, as on the night light page. The iPhone app needs it only while dimmed.
const screenWanted = computed(() => keepScreenOn.value || dimmed.value)
const keepAwake = Capacitor.isNativePlatform() ? useKeepAwake(screenWanted) : null
const screenHeld = computed(() => keepAwake ? keepAwake.held.value : wakeLock.held.value)
// Not at once: being granted takes a moment, also on coming back to the page.
const screenMaySleep = ref(false)
let sleepTimer: ReturnType<typeof setTimeout> | null = null
watch(() => screenWanted.value && !screenHeld.value, unheld => {
  if (sleepTimer) clearTimeout(sleepTimer)
  sleepTimer = null
  if (unheld) sleepTimer = setTimeout(() => { screenMaySleep.value = true }, 2_000)
  else screenMaySleep.value = false
}, { immediate: true })
onBeforeUnmount(() => { if (sleepTimer) clearTimeout(sleepTimer) })
/** Not once there is no room left to ring for: it would lie over what to do then. */
const ringOffered = computed(() => !viewer.nurseryUnavailable.value && viewer.error.value !== viewer.accessRemovedMessage &&
  (!viewer.nativeAudio || viewer.nativeStatus.value?.lostSoundRing !== undefined))
// Refused before, but perhaps not now: Safari wants a tap first, the same one as
// for the sound. Does nothing while the screen is kept on.
const retryScreen = (): void => { void wakeLock.acquire() }
const noteOpener = (event: Event): void => {
  // Whatever was tapped: the page is wanted again. The dark goes slowly enough to catch a second tap.
  if (dimmed.value) return firstTouch.value ? undefined : brighten()
  const button = event.target instanceof Element ? event.target.closest<HTMLElement>('button') : null
  if (button && !button.closest('.watch-sheet, .dim')) opener.value = button
}
/** Any tap turns on the sound the browser holds back. */
const startSound = (): void => {
  retryScreen()
  if (twoRooms.rooms.value) twoRoomsView.value?.tapped()
  else if (mustTap.value) tapToListen()
}
const tapPage = (event: Event): void => {
  // Those do it themselves.
  if (event.target instanceof Element && event.target.closest('.nursery-switcher, .tap-to-listen, .room-strip__mute')) return retryScreen()
  startSound()
}
// Until sound has played, the first touch is only for that: something lies over
// the page and takes it, whole, so that it mutes, zooms or opens nothing. Only the
// first, also if it didn't help: the page must never be out of reach. While sound
// plays and only the alarm needs a tap, Mute and Stop do what they say.
const waitsForTouch = computed(() => twoRooms.rooms.value ? twoRoomsView.value?.waits === true : mustTap.value && soundBlocked.value && !viewer.soundHold.value)
const hasPlayed = computed(() => twoRooms.rooms.value ? twoRoomsView.value?.hears === true : sounding.value === 'live')
const firstTouch = ref(false)
let firstTouchOver = false
let touchedAt: { x: number; y: number } | null = null
let touchTimer: ReturnType<typeof setTimeout> | null = null
/** What the browser still makes of a touch that has ended. */
const TOUCH_LASTS_MS = 400
const TOUCH_ENDS = ['pointerup', 'pointercancel'] as const
const endFirstTouch = (): void => {
  if (touchTimer) clearTimeout(touchTimer)
  if (touchedAt) firstTouchOver = true
  touchTimer = touchedAt = null
  for (const type of TOUCH_ENDS) window.removeEventListener(type, touchEnds, true)
  firstTouch.value = false
}
watch([waitsForTouch, hasPlayed], ([waits, played]) => {
  firstTouchOver ||= played
  if (waits && !firstTouchOver) firstTouch.value = true
  else if (!touchedAt) endFirstTouch()
}, { immediate: true })
const touchBegins = (event: PointerEvent): void => {
  touchedAt ??= { x: event.clientX, y: event.clientY }
  // Of the whole page: a mouse may be let go anywhere else.
  for (const type of TOUCH_ENDS) window.addEventListener(type, touchEnds, true)
}
function touchEnds (event: PointerEvent): void {
  // Let go outside of what took it: no click comes that could end it, and the next one is a click like any other.
  if (!(event.target instanceof Element && event.target.closest('.watch__first-touch'))) {
    startSound()
    return endFirstTouch()
  }
  // One that moved may never become a click.
  if (touchedAt && Math.hypot(event.clientX - touchedAt.x, event.clientY - touchedAt.y) > 8) startSound()
  touchTimer ??= setTimeout(endFirstTouch, TOUCH_LASTS_MS)
}
onBeforeUnmount(endFirstTouch)
const picture = ref<InstanceType<typeof RoomPicture> | null>(null)
const dim = (): void => {
  showMore.value = false
  dimmed.value = true
}
const brighten = (): void => { dimmed.value = false }
const afterDark = (): void => {
  if (!document.activeElement || document.activeElement === document.body) opener.value?.focus({ preventScroll: true })
}
const enlarged = ref(false)
watch(viewer.nurseryId, () => { enlarged.value = false })
const openLostSound = (): void => {
  showMore.value = false
  lostSoundOpen.value = true
}
/** The whole page, so that its warnings stay in sight. Not on an iPhone, whose browsers can't. */
const canFill = typeof document !== 'undefined' && document.fullscreenEnabled === true
const fillScreen = (): void => {
  showMore.value = false
  void document.documentElement.requestFullscreen().catch(() => undefined)
}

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
/** Whether the room of a tapped notification can be opened is being asked. */
const askingForTapped = ref(false)
/** Why it wasn't opened. */
const notOpened = refAutoReset<string | null>(null, 30_000)
const statusLabel = computed(() => {
  if (viewer.error.value === viewer.accessRemovedMessage) return 'Signed out'
  if (viewer.nurseryUnavailable.value) return 'Not monitoring'
  if (viewer.state.value === 'connected' && !viewer.videoAvailable.value) return soundOnly.value ?? 'Connected · waiting for nursery camera'
  if (viewer.state.value === 'connected' && viewer.picture.value === 'waiting') return 'Connected · waiting for picture'
  if (viewer.state.value === 'connected' && viewer.picture.value === 'unchecked') return 'Connected · picture not checked'
  if (pictureStuck.value) return viewer.picture.value === 'frozen' ? 'Picture frozen' : 'No picture'
  if (viewer.state.value === 'connected' && viewer.talks.value && ['live', 'unknown'].includes(sounding.value)) return TALKS[viewer.talks.value]
  if (viewer.state.value === 'connected' && sounding.value !== 'live') {
    return {
      silent: 'Microphone is silent', unknown: 'Connected · microphone not checked', none: heardBefore.value || viewer.nativeStatus.value?.alerting ? 'Connected · no sound' : 'Connected · no sound yet',
      muted: 'Muted', blocked: viewer.soundHold.value ? 'Sound interrupted' : 'Picture only, no sound yet'
    }[sounding.value]
  }
  if (askingForTapped.value && viewer.state.value === 'disabled') return 'Connecting'
  if (viewer.state.value === 'away') return OUT_OF_REACH
  const { state } = viewer
  return state.value === 'connected' ? 'Live' : state.value.charAt(0).toUpperCase() + state.value.slice(1)
})
/** iPhone app: this room is loud. */
const loudNow = computed(() => {
  const native = viewer.nativeStatus.value
  return native?.loud === true && (!native.nurseryId || native.nurseryId === viewer.nurseryId.value) &&
    viewer.state.value === 'connected' && ['live', 'muted', 'unknown'].includes(sounding.value)
})
const { on: loudAlerts, silent: onIPad } = useLoudAlerts()
const statusTone = computed(() => {
  if (statusLabel.value === 'Live') return 'good'
  if (['error', 'offline', 'reconnecting', 'away'].includes(viewer.state.value) || pictureStuck.value || sounding.value === 'silent' || (sounding.value === 'blocked' && viewer.soundHold.value)) return 'bad'
  return heardBefore.value && sounding.value === 'none' ? 'bad' : 'waiting'
})
const lockedHere = computed(() => {
  const native = viewer.nativeStatus.value
  // The app may still be playing another room.
  return notListening.value || (native?.nurseryId && native.nurseryId !== viewer.nurseryId.value) ? 'unsure' : lockedPhone(native, noRing.value === null)
})
/** Two rooms say it for themselves. */
const night = computed(() => twoRooms.rooms.value
  ? twoRoomsView.value?.night ?? { status: 'Connecting', well: false, gone: false, locked: 'unsure' as const }
  : { status: `${viewer.nurseryName.value ?? 'Nursery'}: ${loudLabel(statusLabel.value, loudNow.value)}`, well: statusLabel.value === 'Live' && !loudNow.value, gone: viewer.nurseryUnavailable.value || ['error', 'away'].includes(viewer.state.value), locked: lockedHere.value })
/** What a lost sound would do if the phone is locked instead. */
const locked = computed(() => viewer.nativeAudio && viewer.backgroundSound.value ? night.value.locked : 'stops')
// A room that is over has no alert at the top, so its words have to be seen: never dark with one.
watch(() => dimmed.value && night.value.gone, hides => { if (hides) dimmed.value = false }, { flush: 'sync' })
/** For the mute switch, which stays once this room's sound has started here: nothing may move under a finger while it is lost. */
const muteSwitch = computed(() => {
  if (viewer.nurseryUnavailable.value || ['error', 'away'].includes(viewer.state.value) || viewer.nativeAudioStopped.value) return null
  if (viewer.muted.value) return true
  if (sounding.value === 'blocked' && !viewer.soundHold.value) return null
  return heardBefore.value || sounding.value === 'live' || (sounding.value === 'unknown' && (viewer.nativeAudio || heard.value !== 'none')) ? false : null
})
const tapMute = (): void => {
  viewer.setMuted(!viewer.muted.value)
  if (!viewer.muted.value && !viewer.nativeAudio) tapToListen()
}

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
  if (viewer.nativeError.value) return 'Audio unavailable. Trying again…'
  if (status.state === 'stopped') return 'Audio stopped. Starting it again…'
  if (status.state === 'paused') return 'Audio paused: Background sound is off'
  if (status.state !== 'connected') return 'Audio reconnecting'
  return null
})
// iOS: with notifications off, a drop or a stopped monitor can't reach a
// locked phone. Say so while it can still be fixed. Not once native audio has
// stopped: nothing is listening to warn about, and the setting is only
// re-read while it runs.
const notifications = computed(() => notificationsHere(viewer.nativeStatus.value))
const notificationsOff = computed(() =>
  viewer.nativeAudio && viewer.state.value !== 'error' && viewer.nativeStatus.value?.state !== 'stopped' &&
  viewer.nativeStatus.value?.notificationsAllowed === false)

/** iPhone app: nothing is listening, so nothing keeps playing and nothing would alert. */
const notListening = computed(() => viewer.nativeAudio &&
  (viewer.nativeAudioStopped.value || Boolean(viewer.nativeError.value) || viewer.nurseryUnavailable.value || viewer.error.value === viewer.accessRemovedMessage))

const localNetworkOff = computed(() =>
  viewer.nativeAudio && viewer.state.value !== 'error' && viewer.nativeStatus.value?.localNetworkBlocked === true)

const stopScan = (): void => {
  scannerControls?.stop()
  scannerControls = null
  scanning.value = false
}

const useCode = async (payload: string): Promise<void> => {
  // A double tap, or the scanner reporting the same QR twice before it stops,
  // must not redeem the invitation twice.
  if (pairing.value) return
  // An invitation sent from a parent's phone: the join screen handles those.
  const code = readCode(payload)
  if (code?.join) {
    stopScan()
    offerJoinInvite(code.join)
    await navigateTo('/join/')
    return
  }
  if (!code) {
    pairingError.value = 'That’s not a RiseLight code.'
    return
  }
  stopScan()
  pairingError.value = null
  const { invite, claim } = code
  // A bare secret doesn't say which it is, and has only ever been typed to link a phone.
  codeRanOut.value = false
  // Said already, for the code before this one.
  if (invite && startsFamily.value) return pair(invite)
  ipadCode.value = !invite ? 'notLinked' : claim && claim !== invite ? 'ask' : null
  // It says which nursery it is from: ask before linking, by name.
  if (!invite || code.name || ipadCode.value) {
    invitedBy.value = code.name
    linkInvite.value = invite
    return
  }
  await pair(invite)
}

const pair = async (invite: string): Promise<void> => {
  if (pairing.value) return
  ipadCode.value = null
  cancelPairing()
  const attempt = pairingAttempt
  pairing.value = true
  pairingError.value = null
  const secret = lastTry?.invite === invite ? lastTry.secret : randomSecret()
  lastTry = { invite, secret }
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
        let unnamed: NurseryChoice | null = null
        try {
          await viewer.saveCredential(credential)
          if (stillWanted()) unnamed = await roomToName(credential)
        } finally {
          approving.value = false
        }
        // Left the page while the credential was saving: keep it, but don't
        // open a connection nobody is watching.
        if (!stillWanted()) return
        linkInvite.value = null
        pairing.value = false
        fingerprint.value = null
        if (unnamed) naming.value = unnamed
        else await enterFirst()
      },
      // Its code is used up either way.
      onRejected: () => {
        startOver()
        pairingError.value = 'The iPad turned this down. To try again, get a new code on it and scan that.'
      },
      onTimeout: () => {
        startOver()
        pairingError.value = 'Nobody tapped Approve in time. Get a new code on the iPad and scan that.'
      },
      onError: handlePairingError
    })
    pairingPoll.start()
  } catch (cause) {
    if (attempt !== pairingAttempt) return
    const first = startsFamily.value
    if (cause instanceof MonitorApiError && cause.status === 410) {
      startOver()
      startsFamily.value = first
      codeRanOut.value = true
      return
    }
    handlePairingError(cause)
    // Back to the question, with what went wrong beside it.
    if (first && linkInvite.value) ipadCode.value = 'ask'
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
  ipadCode.value = null
  startsFamily.value = codeRanOut.value = false
}
/** No, this is our first room. */
const startFamily = async (invite: string): Promise<void> => {
  startsFamily.value = true
  linkInvite.value = invite
  await pair(invite)
}

/** From the card for a phone that isn't linked. The code in hand can start the new family. */
const goOn = async (next: string): Promise<void> => {
  if (next === '/link/#first' && linkInvite.value) await startFamily(linkInvite.value)
  else await navigateTo(next)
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
      if (result) void useCode(result.getText())
    })
  } catch (cause) {
    pairingError.value = scannerProblem(cause)
    stopScan()
  }
}

/** The server lets this phone in after all. */
const letIn = async (): Promise<void> => {
  if (viewer.error.value === viewer.accessRemovedMessage) await viewer.readmit()
}
/** From a sheet that lies over the page. What went wrong is said where it can be tried again. */
const leaveFromSheet = async (next: string): Promise<void> => {
  await leaveFamily(next)
  if (leaveError.value) {
    closeAdding()
    showFamily.value = null
    confirmingLeave.value = true
  }
}
/** Of a person with an account: their next phone comes from that, so this one isn't kept. Without an answer it stays in their list. */
const endAccess = (credential: DeviceCredential): Promise<unknown> => signOutDevice(credential).catch(() => undefined)
const leaveFamily = async (next = '/link/'): Promise<void> => {
  stopScan()
  cancelPairing()
  leaveError.value = null
  // Its own secret is needed to end its access; it is given up below either way.
  const leaving = signsInWith.value ? { ...viewer.credential.value } as DeviceCredential : null
  try {
    await viewer.leave()
    if (leaving) void endAccess(leaving)
  } catch (cause) {
    if (cause instanceof AlreadyInFamilyError) {
      // Another tab had moved this phone: that family is shown now, and kept.
      family.forget()
      familyInvites.forget()
      confirmingLeave.value = false
      showFamily.value = null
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
  showFamily.value = null
  // It was a parent's phone, and is about to be one again, unless somebody chose its light.
  if (isPhoneHere() && readOpensOn(getBrowserStorage()) !== 'light') writeOpensOn(getBrowserStorage(), 'rooms')
  // A nursery's link that waited for this is on this page.
  if (!linkInvite.value) await navigateTo(next)
}

const openFamily = async (part: 'rooms' | 'people' | 'account'): Promise<void> => {
  showMore.value = false
  showFamily.value = part
  if (part !== 'account') await family.refresh()
}

let roomsOpened = false
const openRooms = async (): Promise<void> => {
  if (!viewer.credential.value || viewer.credential.value.role === 'monitor') return
  const two = twoRooms.restore(viewer.credential.value.deviceId)
  roomsOpened = true
  if (!await openTapped() && !two) await viewer.connect()
}
const TAPPED_LIMIT_MS = 5_000
/** Whether this phone may open it now, or null without an answer. */
const canOpen = async (room: NurseryChoice, credential: DeviceCredential): Promise<boolean | null> => {
  try {
    await inLimit(nurseries.refreshNow(credential), TAPPED_LIMIT_MS, () => undefined)
    return nurseries.list.value?.nurseries.some(({ id }) => id === room.id) ?? null
  } catch (cause) {
    return cause instanceof MonitorApiError && (cause.status === 401 || cause.status === 403) ? false : null
  }
}
/** Also while it reconnects: the sound and alarm of the iPhone app may still be going. */
const somethingOn = (): boolean => twoRooms.rooms.value !== null || !NOT_WATCHING.includes(viewer.state.value)
let taps = 0
/**
 * From a notification of sound or motion. What is on goes on until it is known
 * that this room can be opened, and after if it can't or nobody answers. Two
 * rooms on screen stay, if it is about one of them. False if there is nothing new to open.
 */
const openTapped = async (): Promise<boolean> => {
  const room = tappedRoom.value
  tappedRoom.value = null
  const credential = viewer.credential.value
  if (!room || !credential) return false
  const tap = ++taps
  showMore.value = showNotices.value = false
  closeAdding()
  showFamily.value = null
  notOpened.value = null
  askingForTapped.value = false
  const shown = twoRooms.rooms.value
  if (shown?.some(({ id }) => id === room.id)) return false
  const before = viewer.nurseryId.value
  if (!shown && before === room.id && somethingOn()) {
    await seeRoom(room)
    return true
  }
  askingForTapped.value = true
  const opens = await canOpen(room, credential)
  // Another was tapped or chosen meanwhile, or the family was left.
  if (tap !== taps) return true
  askingForTapped.value = false
  if (viewer.credential.value?.deviceId !== credential.deviceId || twoRooms.rooms.value !== shown || (before && viewer.nurseryId.value && viewer.nurseryId.value !== before)) return true
  // With nothing on there is nothing to lose, and connecting says what is wrong.
  if (opens ?? !somethingOn()) {
    await seeRoom(room)
    return true
  }
  notOpened.value = opens === null ? `Couldn’t open ${room.displayName}. Check your connection.` : `This phone can’t open ${room.displayName} any more.`
  return false
}
// The one that opened the app waits until its rooms are open.
watch(tappedRoom, async room => {
  if (!room || !roomsOpened) return
  // Tapped while the first was still being asked about: then nothing is open yet.
  if (!await openTapped() && !twoRooms.rooms.value && viewer.state.value === 'disabled') await viewer.connect()
})

onMounted(async () => {
  void stopLeftoverAlerts()
  const url = new URL(window.location.href)
  const invited = url.searchParams.get('invite')
  const claimed = url.searchParams.has('claim')
  if (invited) {
    // Keep the one-time code out of browser history and screenshots of the URL.
    invitedBy.value = nurseryNameIn(url.href)
    url.searchParams.delete('invite')
    url.hash = ''
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
    linkInvite.value = parsePairingPayload(invited)
    if (!linkInvite.value) pairingError.value = 'That invitation link is incomplete. Ask for a new one.'
  }
  if (claimed) {
    url.searchParams.delete('claim')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  }
  await viewer.loadCredential()
  // Waiting to be approved into a family: back to that screen, also with an iPad's code. It would start another family, or needs this one first.
  if (!viewer.credential.value && (claimed || !invited) && await usePendingJoin().load()) {
    ipadCodeUnused.value = claimed
    await navigateTo('/join/', { replace: true })
    return
  }
  // One code may carry both: in a family it is about the iPad, without one about this phone.
  if (claimed && viewer.credential.value) {
    dismissLink()
    pairingError.value = null
    openedClaim.value = true
    void checkClaimAccess(viewer.credential.value as DeviceCredential)
  } else if (claimed && !pairingError.value) ipadCode.value = linkInvite.value ? 'ask' : 'notLinked'
  await openRooms()
})
onBeforeUnmount(() => {
  addNurseryWanted.value = openedClaim.value = false
  stopScan()
  cancelPairing()
  if (silentTimer) clearTimeout(silentTimer)
  if (linkedTimer) clearTimeout(linkedTimer)
})
</script>

<template>
  <main class="monitor-page" @click.capture="noteOpener" @click="tapPage">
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

    <div v-else-if="naming && viewer.credential.value" class="join-page">
      <NameRoom :room="naming" :credential="viewer.credential.value" @done="enterFirst" />
    </div>

    <div v-else-if="!viewer.credential.value || approving" class="join-page">
      <div class="join-card">
        <div v-if="pairing" class="text-center" role="status" data-testid="pairing">
          <h1 class="join-title">{{ approving ? 'Approved' : 'Now look at the iPad' }}</h1>
          <p v-if="approving" class="join-text">One moment…</p>
          <template v-else>
            <p v-if="fingerprint" class="join-code">{{ fingerprint }}</p>
            <p class="join-text">{{ fingerprint ? 'If it shows this number, tap Approve there.' : 'Asking the iPad…' }}</p>
            <button class="join-secondary" @click="startOver">Stop</button>
          </template>
        </div>

        <NotLinked v-else-if="ipadCode === 'notLinked'" @go="goOn" @back="linkInvite ? ipadCode = 'ask' : startOver()" />

        <div v-else-if="ipadCode === 'ask' && linkInvite" data-testid="already-watching">
          <h1 class="join-title">Do you already watch a room with RiseLight?</h1>
          <p class="join-text">{{ inApp ? 'In a browser on this phone, or on another phone.' : 'In this phone’s RiseLight app, in another browser, or on another phone.' }}</p>
          <button class="join-primary" @click="ipadCode = 'notLinked'">Yes, I already use it</button>
          <button class="join-primary join-primary--other" @click="startFamily(linkInvite)">No, this is our first room</button>
          <p class="join-text mt-3 mb-0">Choosing No starts a new family. Phones that watch your other rooms won’t see it.</p>
          <p v-if="pairingError" class="join-error" role="alert">{{ pairingError }}</p>
        </div>

        <div v-else-if="codeRanOut" data-testid="code-ran-out">
          <h1 class="join-title">That code ran out</h1>
          <p class="join-text">The iPad is showing a new one. If its screen went back to the light, tap <b>Set up baby monitor</b> again. In an older version, make a new code there.</p>
          <video v-if="scanning" ref="scanVideo" class="scan-preview" muted playsinline aria-label="QR scanner preview" />
          <button v-if="!scanning" class="join-primary" @click="startScan">Scan the new code</button>
          <button v-else class="join-secondary" @click="stopScan">Stop scanning</button>
          <button v-if="!scanning" class="join-secondary" @click="startOver">Not now</button>
          <p v-if="pairingError" class="join-error" role="alert">{{ pairingError }}</p>
        </div>

        <template v-else>
          <h1 class="join-title">{{ linkInvite ? invitedBy ? `Link to ${invitedBy}?` : 'Watch the nursery' : 'Join family monitor' }}</h1>
          <p class="join-text">
            {{ linkInvite
              ? invitedBy
                ? 'Check that this is the name on the nursery screen in front of you. Then approve this device there.'
                : 'Name this device, then approve it on the nursery screen.'
              : 'The nursery or family owner must create and approve a one-time invitation.' }}
          </p>

          <label class="join-label" for="device-name">Name this device</label>
          <input id="device-name" v-model="deviceName" maxlength="40" class="join-input mb-4" autocomplete="off">

          <template v-if="linkInvite">
            <button class="control-button w-full" style="overflow-wrap: anywhere" @click="pair(linkInvite)">{{ invitedBy ? `Link to ${invitedBy}` : 'Join' }}</button>
            <button v-if="invitedBy" class="join-secondary" @click="startOver">Not this one</button>
          </template>
          <template v-else>
            <video v-if="scanning" ref="scanVideo" class="scan-preview" muted playsinline aria-label="QR scanner preview" />
            <button v-if="!scanning" class="control-button w-full" @click="startScan">Scan invitation QR</button>
            <button v-else class="control-button w-full mt-3" @click="stopScan">Stop scanning</button>

            <details class="mt-5 text-sm text-white/60">
              <summary>Enter invitation manually</summary>
              <textarea v-model="inviteText" class="monitor-input mt-3 h-20" aria-label="Invitation code" />
              <button class="control-button w-full mt-2" @click="useCode(inviteText)">Request access</button>
            </details>
            <NuxtLink to="/join/" class="join-secondary">I have an invitation code</NuxtLink>
          </template>
          <p v-if="pairingError" class="join-error" role="alert">{{ pairingError }}</p>
        </template>
      </div>
    </div>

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
      <div class="watch" :class="notch && `watch--notch-${notch}`">
      <!-- Outside everything that scrolls or opens: nothing covers it or pushes it away. -->
      <div ref="alerts" class="watch__alerts">
        <p v-if="notOpened && viewer.error.value !== viewer.accessRemovedMessage" class="monitor-audio-notice" role="alert" data-testid="not-opened">{{ notOpened }}</p>
        <template v-if="!twoRooms.rooms.value">
          <RoomAlarm v-if="alarmOn || watchesSound" :key="visit" ref="roomAlarm" :viewer="viewer" :on="alarmOn" @sound="value => { lastHeard = value }" @received="heardBefore = true" @blocked="value => { alarmBlocked = value }" />
          <p v-if="soundNotice" class="monitor-audio-notice" :class="{ 'monitor-audio-notice--same': soundNotice.startsWith('No sound from') }" :role="noSound ? 'alert' : 'status'">{{ soundNotice }}</p>
          <TapToListen v-if="mustTap" :sound="!viewer.muted.value" :alarm="tapToRing" :may-not-ring="mayNotRing" :rings="roomAlarm?.waitsForTap" :hold="viewer.soundHold.value" :sleepy="screenMaySleep" @tap="tapToListen" />
          <TryAgain v-if="viewer.nativeCantStart.value" @tap="viewer.enableAudio" />
        </template>
      </div>
      <div ref="sheets" class="watch__rest">
      <div class="watch__view" :class="twoRooms.rooms.value ? 'watch__view--two' : 'watch__view--one'">
        <header class="watch__bar">
          <NurserySwitcher
            :credential="viewer.credential.value"
            :current-id="twoRooms.rooms.value ? null : viewer.nurseryId.value"
            :state="viewer.state.value"
            :video-available="viewer.videoAvailable.value"
            :live="statusLabel === 'Live'"
            :unavailable="viewer.nurseryUnavailable.value"
            :two="twoRooms.rooms.value ? 'shown' : canSeeTwo ? 'offered' : undefined"
            @switch="room => twoRooms.rooms.value ? seeOne(room) : viewer.switchNursery(room)"
            @two="seeTwo"
          />
          <button ref="more" class="watch__more" aria-label="More" aria-haspopup="dialog" @click="showMore = true">
            •••
            <span v-if="familyInvites.waitingCount.value" class="monitor-badge" role="status" :aria-label="`${familyInvites.waitingCount.value} waiting for approval`">{{ familyInvites.waitingCount.value }}</span>
          </button>
        </header>
        <NewConnectionNotice :credential="viewer.credential.value" />
        <NewDeviceNotice :credential="viewer.credential.value" />
        <TwoRooms
          v-if="twoRooms.rooms.value"
          ref="twoRoomsView"
          :credential="viewer.credential.value"
          :rooms="twoRooms.rooms.value"
          :native-audio="viewer.nativeAudio"
          :background-sound="viewer.backgroundSound.value"
          :picture-filter="nightView.filter.value"
          :screen-may-sleep="screenMaySleep"
          @replace="replaceRoom"
          @single="seeOne"
          @refused="twoRoomsRefused"
        />
        <template v-else>
          <audio :ref="element => { audio = element as HTMLAudioElement | null; viewer.setAudioElement(audio) }" autoplay class="hidden" />
          <ListeningLine :words="sounding === 'live' ? 'Listening' : null" :muted="muteSwitch === true" :level="viewer.soundLevel" :needs-level="viewer.nativeAudio" />
          <RoomStrip class="watch__strip" :room="viewer.nurseryUnavailable.value ? null : viewer.nurseryId.value" :name="viewer.nurseryName.value ?? 'Nursery'" :status="justLinked && viewer.nurseryName.value ? `Linked to ${viewer.nurseryName.value}` : loudLabel(statusLabel, loudNow)" :tone="statusTone" :muted="muteSwitch" @mute="tapMute">
            <SnapshotButton :viewer="viewer" :name="viewer.nurseryName.value ?? 'the nursery'" @save="picture?.save()" />
          </RoomStrip>
          <RoomPicture v-show="viewer.videoAvailable.value" ref="picture" class="watch__picture" :class="{ 'watch__picture--large': enlarged }" :viewer="viewer" :name="viewer.nurseryName.value ?? 'the nursery'" :large="enlarged" :filter="nightView.filter.value" @resize="enlarged = !enlarged" />
          <div v-if="!viewer.videoAvailable.value" class="watch__empty">
            <div v-if="!viewer.nurseryUnavailable.value && !waitingReason && viewer.error.value !== viewer.accessRemovedMessage" class="pulse-ring" />
            <template v-if="waitingReason">
              <p class="text-xl font-semibold text-amber-300" role="alert">{{ waitingReason.title }}</p>
              <p>{{ waitingReason.detail }}</p>
              <button v-if="waitingReason.tryAgain" class="monitor-round-button monitor-round-button--primary" @click="viewer.tryAgain()">Try again</button>
              <button v-if="waitingReason.reconnect && familyRooms.canAdd.value" class="monitor-round-button monitor-round-button--primary" @click="reconnectIPad(waitingReason.reconnect)">Reconnect its iPad</button>
            </template>
            <SignedOut v-if="viewer.error.value === viewer.accessRemovedMessage" :credential="viewer.credential.value" :leave="leaveFamily" @allowed="viewer.readmit" />
            <p v-else-if="viewer.error.value" class="text-sm text-red-300" role="alert">{{ viewer.error.value }}</p>
            <p v-if="leaveError && !confirmingLeave" class="text-sm text-red-300" role="alert">{{ leaveError }}</p>
          </div>
          <TalkButton v-if="!viewer.nurseryUnavailable.value && !['error', 'away'].includes(viewer.state.value)" class="watch__talk" :viewer="viewer" :name="viewer.nurseryName.value ?? 'Nursery'" />
          <RoomControl v-if="!viewer.nurseryUnavailable.value && viewer.state.value !== 'away' && viewer.error.value !== viewer.accessRemovedMessage" class="watch__control" :viewer="viewer" :name="viewer.nurseryName.value ?? 'the nursery'" />
          <WatchNotices
            class="watch__notices"
            :in-app="viewer.nativeAudio"
            :ring-setting="ringOffered"
            :notifications="notifications"
            :notifications-off="notificationsOff"
            :local-network-off="localNetworkOff"
            :background-sound="viewer.backgroundSound.value"
            :not-listening-to="notListening ? viewer.nurseryName.value ?? 'the nursery' : undefined"
            :listens-to-none="notListening"
            :screen-may-sleep="screenMaySleep"
            :tap-first="tapToRing"
            :interrupted="Boolean(viewer.soundHold.value)"
            :may-not-ring="mayNotRing"
            :no-ring-for="alarmOn || viewer.nativeAudio ? undefined : viewer.nurseryName.value ?? 'the nursery'"
            :rooms="viewer.nurseryId.value ? [{ id: viewer.nurseryId.value, name: viewer.nurseryName.value ?? 'the nursery' }] : []"
          />
        </template>
      </div>

      <div v-if="openedClaim && !claimAccess && viewer.error.value !== viewer.accessRemovedMessage" class="monitor-leave" data-testid="claim-checking">
        <p class="font-medium" role="status">Checking this phone’s access…</p>
        <button class="monitor-round-button w-full mt-3" @click="openedClaim = false">Not now</button>
      </div>
      <div v-else-if="openedClaim && viewer.error.value !== viewer.accessRemovedMessage" class="monitor-leave" role="group" aria-labelledby="claim-opened" data-testid="claim-opened">
        <div class="monitor-leave__text" tabindex="0">
          <p id="claim-opened" class="font-medium" role="alert">{{ familyRooms.canAdd.value ? 'Scan the iPad again from here' : 'This phone can’t add an iPad' }}</p>
          <p class="text-sm mt-1">{{ familyRooms.canAdd.value ? 'To keep your family safe, RiseLight only adds an iPad you scan inside RiseLight.' : 'It can watch your rooms. Ask the person who set up RiseLight, or another admin, to scan the code.' }}</p>
          <p class="text-sm mt-1 text-amber-200">Did someone send you this link? Ignore it.</p>
        </div>
        <button v-if="familyRooms.canAdd.value" class="monitor-round-button monitor-round-button--primary w-full mt-3" @click="scanInstead">Scan the iPad’s code</button>
        <button class="monitor-round-button w-full mt-2" @click="openedClaim = false">{{ familyRooms.canAdd.value ? 'Not now' : 'Back to my rooms' }}</button>
      </div>

      <WatchSheet v-if="showMore" title="More" @close="showMore = false">
        <h3 class="more__heading">Picture and sound</h3>
        <button class="more__row" :aria-pressed="nightView.enabled.value" @click="nightView.cycle"><span>Night view</span> <span>{{ nightView.label.value }}</span></button>
        <button v-for="(room, at) in crowded" :key="at" class="more__row" :disabled="!savable(room)" @click="savable(room)?.save(); showMore = false"><span>Save a picture of {{ room.name }}</span></button>
        <PictureWindowRows :background-sound="viewer.backgroundSound.value" @opened="showMore = false" />
        <button class="more__row" :disabled="night.gone" @click="dim"><span>Dim the screen for the night</span></button>
        <p class="more__note">{{ night.gone ? 'Not now: a room here isn’t being monitored, and that has to stay in sight.' : `Almost black, with RiseLight open. ${LOCKED_WORDS[locked].more}` }}</p>
        <template v-if="viewer.nativeAudio">
          <button class="more__row" :aria-pressed="viewer.backgroundSound.value" @click="viewer.setBackgroundSound(!viewer.backgroundSound.value)"><span>Background sound</span> <span>{{ viewer.backgroundSound.value ? 'On' : 'Off' }}</span></button>
          <p class="more__note">On: keeps playing when you leave the app or lock your phone, alongside other apps. Off: plays only while RiseLight is open.</p>
        </template>
        <button v-if="ringOffered || twoRooms.rooms.value" class="more__row" @click="openLostSound"><span>{{ loudAlerts === null ? 'If the sound is lost' : `Alerts on this ${onIPad ? 'iPad' : 'phone'}` }}</span> <span>Ring {{ ringOn ? 'on' : 'off' }} ›</span></button>
        <button v-if="noticesOffered" class="more__row" data-testid="open-notices" @click="openNotices"><span>Alerts when nobody’s watching</span> <span>›</span></button>
        <button v-if="canFill" class="more__row" @click="fillScreen"><span>Full screen</span></button>
        <h3 class="more__heading">Family</h3>
        <template v-if="credentialRole === 'owner'">
          <button class="more__row" @click="addNursery"><span>Scan an iPad’s code<small class="block text-xs text-white/65">Add a nursery, or reconnect one</small></span> <span>›</span></button>
          <button class="more__row" @click="openFamily('rooms')"><span>Rooms</span> <span>›</span></button>
        </template>
        <button class="more__row" @click="openFamily('people')"><span>People and invitations</span> <span>{{ familyInvites.waitingCount.value ? `${familyInvites.waitingCount.value} waiting` : '' }} ›</span></button>
        <button v-if="nurseries.list.value?.accounts" class="more__row" @click="openFamily('account')"><span>Account</span> <span>{{ signsInWith ? PROVIDER_LABEL[signsInWith] : '' }} ›</span></button>
        <h3 class="more__heading">This phone</h3>
        <NuxtLink to="/" class="more__row"><span>Use as a night light</span> <span>›</span></NuxtLink>
        <button class="more__row more__row--leave" @click="askToLeave">{{ signsInWith ? 'Sign out this phone' : 'Leave this family' }}</button>
      </WatchSheet>

      <WatchSheet v-if="showNotices" title="Alerts when nobody’s watching" :opener="more" @close="showNotices = false">
        <NoticeSettings :credential="viewer.credential.value" />
      </WatchSheet>

      <Transition name="dim" @after-leave="afterDark">
        <DimScreen v-if="dimmed" :status="night.status" :well="night.well" :held="screenHeld" :may-sleep="screenMaySleep" :locked="locked" @back="brighten" />
      </Transition>

      <div v-if="confirmingLeave" class="monitor-leave" role="group" :aria-label="signsInWith ? 'Sign out this phone' : 'Leave this family'">
        <div class="monitor-leave__text" tabindex="0">
          <p class="font-medium">{{ signsInWith ? 'Sign out this phone?' : 'Leave this family?' }}</p>
          <p class="text-sm mt-1 break-words" role="status">This phone will {{ familyRooms.lost.value }}. {{ signsInWith ? `Your other phones stay as they are. To watch here again, ${canSignInHere() ? `sign in with ${PROVIDER_LABEL[signsInWith]}` : 'link it with a code from one of them'}.` : 'To watch again, it has to be invited again.' }}</p>
        </div>
        <div class="flex gap-2 mt-3">
          <button class="monitor-round-button monitor-round-button--primary flex-1" @click="leaveFamily()">{{ signsInWith ? 'Sign out' : 'Leave' }}</button>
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

      <aside v-if="addNurseryWanted && familyRooms.canAdd.value" class="family-sheet" aria-label="Add or reconnect an iPad" data-testid="add-instead">
        <div class="flex justify-between items-center mb-4">
          <h2 class="text-lg font-semibold">Add or reconnect an iPad</h2>
          <button class="min-h-[44px] px-2" @click="closeAdding">Done</button>
        </div>
        <NurseryAdd :credential="viewer.credential.value" start-open :room="roomToReconnect" @closed="closeAdding" @see="seeRoom" @leave="leaveFromSheet" @allowed="letIn" />
      </aside>

      <aside v-if="showFamily" class="family-sheet">
        <div class="flex justify-between items-center mb-4">
          <h2 class="text-lg font-semibold">{{ showFamily === 'rooms' ? 'Rooms' : showFamily === 'account' ? 'Account' : 'People and invitations' }}</h2>
          <button class="min-h-[44px] px-2" @click="showFamily = null">Done</button>
        </div>
        <NurseryManager v-if="showFamily === 'rooms'" :credential="viewer.credential.value" @see="seeRoom" @leave="leaveFromSheet" @allowed="letIn" />
        <AccountCard v-else-if="showFamily === 'account'" :credential="viewer.credential.value" />
        <template v-else>
          <FamilyInvites @changed="family.refresh" />
          <h3 v-if="family.devices.value.length" class="text-sm font-medium mt-6">Who has access</h3>
          <FamilyPeople v-if="family.devices.value.length" class="mt-2" aria-label="Who has access" />
          <p v-if="family.error.value" class="text-red-300 text-sm mt-3" role="alert">{{ family.error.value }}</p>
          <FamilyCode v-if="nurseries.list.value?.homeOnly && nurseries.list.value.canManage && viewer.credential.value" :code="viewer.credential.value.householdId" />
        </template>
      </aside>
      <div v-if="firstTouch" class="watch__first-touch" aria-hidden="true" data-testid="first-touch" @pointerdown="touchBegins" @click="endFirstTouch" />
      </div>
      </div>
    </template>
  </main>
</template>

<style scoped>
.monitor-page { @apply fixed inset-0 bg-[#05070d] text-white overflow-hidden flex items-center justify-center; touch-action: pan-x pan-y; }
.dim-enter-active, .dim-leave-active { transition: opacity .4s; }
.dim-enter-from, .dim-leave-to { opacity: 0; }
.monitor-card { @apply w-full max-w-md mx-5 rounded-2xl bg-white/10 p-6 shadow-2xl; }
.monitor-input { @apply w-full rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-white outline-none focus:border-blue-400; }
.scan-preview { @apply w-full rounded-xl bg-black aspect-square object-cover; }
.night-view-filters { position: absolute; width: 0; height: 0; overflow: hidden; }
.pulse-ring { @apply w-16 h-16 rounded-full border-4 border-blue-400/50; animation: monitor-pulse 1.8s ease-in-out infinite; }
.watch { @apply absolute inset-0 flex flex-col; --corner-left: 0px; --corner-right: 0px; --left: env(safe-area-inset-left); --right: env(safe-area-inset-right); padding: env(safe-area-inset-top) var(--right) 0 var(--left); }
/* The other side has only the screen's round corners, which reach further in at the very top. */
.watch--notch-left { --right: min(env(safe-area-inset-right), 12px); --corner-right: calc(var(--right) * 2); }
.watch--notch-right { --left: min(env(safe-area-inset-left), 12px); --corner-left: calc(var(--left) * 2); }
.watch__alerts { @apply relative z-10 flex shrink-0 flex-col items-center gap-1 overflow-y-auto px-2; max-height: 75%; }
.watch__alerts:not(:empty) { @apply pt-1; }
/* What is lost comes first, whatever else has to be said. */
.watch__alerts > :deep(.tap-to-listen) { order: 1; }
.watch__rest { @apply relative min-h-0 flex-1; container-type: size; }
.watch__view { @apply absolute inset-0 flex flex-col gap-1 overflow-y-auto; padding-bottom: 0; }
.watch__bar { @apply flex shrink-0 items-center justify-end gap-2 px-2 pt-1; }
.watch__more { @apply relative flex h-[3.25rem] w-12 shrink-0 items-center justify-center rounded-2xl bg-white/10; }
/* Its own shape, and smaller where the words need the room. */
.watch__picture { aspect-ratio: var(--ratio); flex: 0 1 auto; min-height: 8rem; }
.watch__picture--large { aspect-ratio: auto; flex: 1 1 8rem; }
.watch__empty { @apply flex shrink-0 flex-col items-center justify-center gap-2 bg-black px-6 py-4 text-center text-white/85; min-height: 10rem; overflow-wrap: anywhere; }
/* Over everything that isn't a warning. */
.watch__first-touch { @apply absolute inset-0; z-index: 30; touch-action: none; }
.monitor-audio-notice { @apply w-full max-w-md rounded-xl bg-red-600 px-4 py-1.5 text-center text-sm font-semibold; overflow-wrap: anywhere; }
/* The alarm above it says so already, with the time. */
:deep(.room-alarm) ~ .monitor-audio-notice--same { display: none; }
.more__heading { @apply mt-2 text-xs font-semibold text-white/65; }
.more__row { @apply flex min-h-[2.75rem] w-full shrink-0 items-center justify-between gap-3 rounded-xl bg-white/10 px-4 py-1.5 text-left; }
.more__row span + span { @apply shrink-0 text-white/65; }
.more__row:disabled { @apply opacity-50; }
.more__row--leave { @apply text-red-300; }
.more__note { @apply px-1 text-xs text-white/65; }
.monitor-badge { @apply absolute -top-1 -right-1 min-w-[1.25rem] h-5 px-1 rounded-full bg-blue-600 text-xs font-semibold flex items-center justify-center; }
.monitor-round-button { @apply min-w-[5.5rem] h-12 rounded-full bg-black/65 px-4 text-sm; }
.monitor-round-button--primary { @apply bg-blue-600; }
.monitor-leave { @apply absolute z-20 left-4 right-4 mx-auto max-w-sm rounded-2xl bg-[#111827] p-4 shadow-2xl; top: 4rem; }
/* Many long room names scroll; the buttons under them always stay on screen. */
.monitor-leave { @apply flex flex-col; max-height: calc(100% - 4rem - max(1rem, env(safe-area-inset-bottom))); }
.monitor-leave > * { flex-shrink: 0; }
.monitor-leave > .monitor-leave__text { @apply min-h-0 overflow-y-auto; flex-shrink: 1; }
.family-sheet { @apply absolute z-20 right-0 top-0 bottom-0 w-full max-w-sm bg-[#111827] p-5 overflow-y-auto shadow-2xl; padding-bottom: max(1.25rem, env(safe-area-inset-bottom)); }
@keyframes monitor-pulse { 0%, 100% { transform: scale(.85); opacity: .45; } 50% { transform: scale(1.1); opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .pulse-ring { animation: none; } }
/* A phone on its side: the pictures come first, with everything else in slim lines around them. */
@media (orientation: landscape) and (max-height: 500px) {
  .watch__alerts:not(:empty) { @apply px-1; }
  .watch__more { @apply h-11 w-11 rounded-xl; }
  .watch__bar { @apply p-0; }
  /* One picture as high as the page, and beside it what is left of the width, or what its words need. */
  .watch__view--one { @apply grid gap-x-1; grid-template: 'picture listening' auto 'picture bar' auto 'picture strip' auto 'picture talk' auto 'picture control' auto 'picture notices' 1fr / minmax(0, 1fr) max(12rem, min(18rem, 100cqw - 100cqh * 16 / 9)); }
  .watch__view--one > .watch__picture, .watch__view--one > .watch__empty { @apply sticky top-0; grid-area: picture; aspect-ratio: auto; height: 100cqh; min-height: 0; }
  /* Words longer than the page is high start at the top, and scroll. */
  .watch__view--one > .watch__empty { @apply overflow-y-auto; justify-content: safe center; }
  .watch__view--one > .watch__bar { grid-area: bar; @apply items-start; }
  /* Three rooms or more: readable names on two lines, the rest scrolls. */
  .watch__view--one :deep(.nursery-switcher--many) { @apply flex-wrap overflow-y-auto; max-height: 5.75rem; }
  .watch__view--one > .watch__strip { grid-area: strip; @apply flex-wrap py-1; }
  .watch__view--one > .watch__strip :deep(.room-strip__title) { flex-basis: 100%; }
  /* The button below is held while these words change: always on a line of their own, so that it stays under the finger. */
  .watch__view--one:has(> .watch__talk) > .watch__strip :deep(.room-strip__status) { flex-basis: 100%; }
  .watch__view--one > .watch__talk { grid-area: talk; }
  .watch__view--one > .watch__control { grid-area: control; }
  .watch__view--one > .watch__notices { grid-area: notices; align-self: end; }
  /* Two pictures side by side, with the other rooms and ••• in the line under them. */
  .watch__view--two { @apply grid gap-x-1 gap-y-0.5; grid-template: 'tiles tiles' 1fr 'listening bar' auto 'notices bar' auto / minmax(0, 1fr) minmax(0, max-content); }
  .watch__view--two :deep(.two-rooms__tiles) { grid-area: tiles; }
  .watch__view--two :deep(.room-tile:first-child .room-strip) { padding-left: calc(.5rem + var(--corner-left)); }
  .watch__view--two :deep(.room-tile:last-child .room-strip) { padding-right: calc(.5rem + var(--corner-right)); }
  .watch__view--two > .watch__bar { grid-area: bar; @apply sticky bottom-0 z-[5] items-end self-end bg-[#05070d] pt-1; max-width: 45cqw; padding-bottom: max(.25rem, env(safe-area-inset-bottom)); }
  .watch__view--two :deep(.watch-notices) { grid-area: notices; }
  /* Tap to listen says that too, and the same tap is the way out of both. */
  .watch:has(.tap-to-listen) :deep(.watch-notices__sleepy) { display: none; }
  /* Each across the whole screen, except two rooms' own, which stand side by side as the rooms do. */
  .watch__alerts { @apply flex-row flex-wrap items-stretch justify-center; }
  .watch__alerts > :deep(*) { flex: 1 1 100%; }
  .watch__alerts > :deep(.room-tile__alert) { flex: 1 1 40%; }
  /* Inside the red frame, not under it. */
  .watch:has(.room-alarm__frame) .watch__rest { margin: 0 6px 6px; }
  .pulse-ring { @apply hidden; }
}
</style>

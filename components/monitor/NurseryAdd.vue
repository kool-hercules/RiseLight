<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { BrowserQRCodeReader, type IScannerControls } from '@zxing/browser'
import type { DeviceCredential, Nursery, NurseryClaimResume, NurseryClaimStatus } from '../../types/monitor'
import { CONFIRM_REFUSAL_MS, useNurseries, useNurseriesRefresh, type NurseryChoice } from '../../composables/useNurseries'
import { decideNurseryClaim, getNurseryClaimStatus, getUnfinishedNurseryClaim, MonitorApiError, redeemNurseryClaim } from '../../utils/monitorApi'
import { scannerProblem } from '../../utils/capturePermission'
import { isMadeUpName } from '../../utils/nurseryNames'
import { stillWaits, waitText } from '../../utils/newDevice'
import { presenceLabel } from '../../utils/nurseryStatus'
import { readCode } from '../../utils/riseLightCode'
import { isTakenBack, takeBack, wantAgain } from '../../utils/takeBack'
import SignedOut from '../family/SignedOut.vue'

// An owner's or admin's phone scans the code an iPad shows, and says which room
// it is in: one whose iPad was lost, swapped or lost its setup, or a new one.
// Nothing is chosen beforehand, and a room that works takes one more tap. A
// nursery device can add and remove people, so after it approves, this phone has
// the last word. Codes are only taken by scanning: a link could come from anyone.

const props = defineProps<{
  credential: DeviceCredential | null
  /** Straight to scanning, without the button. */
  startOpen?: boolean
  /** The room this was opened for, to list first. */
  room?: string | null
}>()
const emit = defineEmits<{ closed: []; see: [room: NurseryChoice]; leave: [next: string]; allowed: [] }>()

const POLL_MS = 2000
// How many polls the confirmation's own answer gets: longer than the server
// spends closing the old room (rooms.ts), and only that answer says if it did.
const POLLS_TO_WAIT = 7
/** How long the camera waits to hear whether this phone may add an iPad. */
const CHECK_MS = 4000
/** On or off has to be true while somebody chooses by it. */
const ROOMS_MS = 20_000

const nurseries = useNurseries()
type Step = 'closed' | 'scan' | 'problem' | 'choose' | 'sure' | 'name' | 'waiting' | 'confirm' | 'done'
const step = ref<Step>('closed')
const code = ref<string | null>(null)
const name = ref('')
/** What the scanned device calls itself, on its own screen. */
const scanned = ref<string | null>(null)
/** The room this iPad is in; without an id, a new one. Kept when a code has run out. */
const chosen = ref<{ id: string | null; name: string } | null>(null)
/** The working room somebody said may be replaced. */
const accepted = ref<string | null>(null)
const first = ref<string | null>(null)
/** The iPad was asked about another room than the one just chosen. */
const askedOther = ref(false)
const fingerprint = ref('')
const busy = ref(false)
const error = ref<string | null>(null)
const offline = ref(false)
const added = ref('')
const replacing = ref(false)
/** Turned down here, so finding it added anyway is news. */
const unwanted = ref(false)
/** Added, but the room from before could not be closed. */
const stillOpen = ref(false)
const scanVideo = ref<HTMLVideoElement | null>(null)
const scanning = ref(false)
const checking = ref(false)
let scanner: IScannerControls | null = null
let requestId: string | null = null
let poll: ReturnType<typeof setTimeout> | null = null
// Bumped when the attempt is left, so a late answer or camera is dropped.
let attempt = 0

const HOW = 'On the iPad, tap Set up baby monitor if it offers that. Otherwise open Settings > Baby monitor there and tap Add to an existing family.'
const PROBLEMS = {
  ranOut: { title: 'That code ran out', detail: 'The iPad is showing a new one. If its screen went back to the light, tap Set up baby monitor again.', button: 'Scan the new code' },
  unanswered: { title: 'Nobody tapped Approve in time', detail: 'Nothing has changed. Get a new code on the iPad and scan it.', button: 'Scan the new code' },
  turnedDown: { title: 'The iPad turned this down', detail: 'Nothing has changed. To try again, get a new code on the iPad and scan it.', button: 'Scan again' },
  forPhones: { title: 'That code is for adding a phone', detail: `To add an iPad, scan the code for that. ${HOW}`, button: 'Scan again' },
  unknown: { title: 'That’s not a RiseLight code', detail: HOW, button: 'Scan again' },
  noRights: { title: 'This phone can’t add an iPad', detail: 'It can watch your rooms. Ask the person who set up RiseLight, or another admin, to scan the code.', button: null },
  gone: { title: 'This request has ended', detail: 'RiseLight no longer has it. Check your rooms. If the iPad isn’t there, get a new code on it and scan that.', button: 'Scan the new code' },
  // Until it is refused a second time. Then SignedOut.vue says it.
  signedOut: { title: 'Checking this phone’s access…', detail: 'This takes a few seconds.', button: null }
} as const
const problem = ref<keyof typeof PROBLEMS>('unknown')
/** Refused twice, so not a passing fault: from here only linking it again helps. */
const refusedTwice = ref(false)
const isOut = computed(() => step.value === 'problem' && problem.value === 'signedOut' && refusedTwice.value)
const fail = (what: keyof typeof PROBLEMS): void => {
  stopScan()
  const back = !code.value ? 'scan' : step.value === 'name' ? 'name' : 'choose'
  requestId = null
  error.value = null
  offline.value = false
  problem.value = what
  step.value = 'problem'
  if (what === 'signedOut') void lookAgain(attempt, back)
  // It is still good if this turns out to be a passing fault.
  else code.value = null
}
/** After a refusal: until it is refused again, or it was a passing fault and this goes on where it was. */
const lookAgain = async (mine: number, back: 'scan' | 'name' | 'choose'): Promise<void> => {
  while (!refusedTwice.value) {
    const access = await nurseries.checkAccess(props.credential as DeviceCredential)
    if (mine !== attempt) return
    offline.value = access === 'unknown' || access === 'unsure'
    if (access === 'refused') refusedTwice.value = true
    else if (access === 'allowed') {
      if (nurseries.list.value?.canManage === false) return fail('noRights')
      if (back === 'scan') return void scan()
      if (back === 'choose') chosen.value = accepted.value = null
      step.value = back
      return
    } else {
      await new Promise(resolve => setTimeout(resolve, CONFIRM_REFUSAL_MS))
      if (mine !== attempt) return
    }
  }
}
/** The server lets this phone in after all: on with the scan. */
const letIn = (): void => {
  refusedTwice.value = false
  emit('allowed')
  void scan()
}

const isOff = (room: Nursery): boolean => !nurseries.stale.value && room.online === false && !room.asleep && !room.returning
const rooms = computed(() => nurseries.list.value?.nurseries ?? [])
/** The one it was opened for comes first of those that are off. */
const offRooms = computed(() => rooms.value.filter(isOff).sort((a, b) => Number(b.id === first.value) - Number(a.id === first.value)))
const otherRooms = computed(() => rooms.value.filter(room => !isOff(room)))
const known = computed(() => !nurseries.stale.value && otherRooms.value.every(room => room.online))
const room = computed(() => rooms.value.find(item => item.id === chosen.value?.id))
const roomIsOn = computed(() => Boolean(room.value && !nurseries.stale.value && room.value.online))
const roomIsOff = computed(() => Boolean(room.value && isOff(room.value)))
/** It is on in its new place, by a list asked for since. */
const connected = ref(false)
useNurseriesRefresh(() => props.credential as DeviceCredential | null, () => step.value === 'closed' || connected.value ? null : ROOMS_MS)

const stopScan = (): void => {
  scanner?.stop()
  scanner = null
  scanning.value = false
  checking.value = false
}
const reset = (): void => {
  attempt += 1
  if (poll) clearTimeout(poll)
  poll = null
  requestId = null
  unwanted.value = refusedTwice.value = askedOther.value = false
  stillOpen.value = connected.value = false
  offline.value = false
  stopScan()
  error.value = null
  busy.value = false
}
/** With a room: the one to put another device in. */
const open = (id: string | null = null): void => {
  reset()
  code.value = null
  scanned.value = null
  name.value = ''
  chosen.value = null
  accepted.value = null
  first.value = id
  step.value = 'scan'
  void scan()
}
const close = (): void => {
  reset()
  step.value = 'closed'
  emit('closed')
}

const refusedBy = (cause: unknown): 'signedOut' | 'noRights' | null =>
  !(cause instanceof MonitorApiError) ? null : cause.status === 401 ? 'signedOut' : cause.status === 403 ? 'noRights' : null

/** Says so before anyone holds this phone up to an iPad for nothing. No answer is no refusal: the server checks again. */
const checkAccess = async (mine: number): Promise<void> => {
  let refused: 'signedOut' | 'noRights' | null = null
  try {
    await nurseries.refreshNow(props.credential as DeviceCredential | null)
    if (nurseries.list.value?.canManage === false) refused = 'noRights'
  } catch (cause) {
    refused = refusedBy(cause)
  }
  if (refused && mine === attempt && !busy.value && ['scan', 'choose', 'sure', 'name'].includes(step.value)) fail(refused)
}

const useScanned = (payload: string): void => {
  const found = readCode(payload)
  if (!found?.claim) return fail(found ? 'forPhones' : 'unknown')
  stopScan()
  code.value = found.claim
  scanned.value = found.name
  if (chosen.value) return void go()
  if (found.name && !isMadeUpName(found.name)) name.value = found.name
  step.value = 'choose'
}

const scan = async (): Promise<void> => {
  const mine = attempt
  step.value = 'scan'
  error.value = null
  checking.value = true
  await Promise.race([checkAccess(mine), new Promise(resolve => setTimeout(resolve, CHECK_MS))])
  if (mine !== attempt || step.value !== 'scan' || scanning.value) return
  checking.value = false
  scanning.value = true
  await nextTick()
  if (!scanVideo.value) return
  try {
    const reader = new BrowserQRCodeReader(undefined, { delayBetweenScanAttempts: 250 })
    const controls = await reader.decodeFromVideoDevice(undefined, scanVideo.value, result => {
      if (result && scanning.value && mine === attempt) useScanned(result.getText())
    })
    if (mine !== attempt || !scanning.value) controls.stop()
    else scanner = controls
  } catch (cause) {
    if (mine !== attempt || step.value !== 'scan') return
    stopScan()
    error.value = scannerProblem(cause)
  }
}

const chooseRoom = (picked: Nursery): void => {
  if (stillWaits(picked.removableFrom)) {
    error.value = waitText(picked.removableFrom)
    return
  }
  accepted.value = null
  chosen.value = { id: picked.id, name: picked.displayName }
  void go()
}
const chooseNew = (): void => {
  error.value = null
  chosen.value = null
  step.value = 'name'
}
const nameIt = (): void => {
  chosen.value = { id: null, name: name.value.trim() }
  void go()
}
const chooseAgain = (): void => {
  error.value = null
  chosen.value = accepted.value = null
  step.value = 'choose'
}
const replaceIt = (): void => {
  accepted.value = chosen.value?.id ?? null
  void go()
}
/** Asks the iPad, unless the room still works, or may, and nobody has said yet that it may stop. */
const go = async (): Promise<void> => {
  error.value = null
  const id = chosen.value?.id
  if (id && !roomIsOff.value && accepted.value !== id) step.value = 'sure'
  else await submit()
}

const finish = (status: NurseryClaimStatus['status']): void => {
  if (poll) clearTimeout(poll)
  poll = null
  requestId = null
  offline.value = false
  if (status === 'approved') {
    step.value = 'done'
    const mine = attempt
    // The room may have been on until now, with its old iPad.
    const refresh = (): Promise<void> => nurseries.refreshNow(props.credential as DeviceCredential | null).then(() => {
      if (mine === attempt && addedRoom.value?.online) connected.value = true
    }, () => undefined)
    void refresh()
    // It takes a few seconds to come up in the new room.
    setTimeout(() => { void refresh() }, 6000)
    return
  }
  // Turned down may mean the wrong room.
  if (status === 'rejected') chosen.value = accepted.value = null
  fail(status === 'rejected' ? 'turnedDown' : 'unanswered')
}

/** `refused`: how the server turned down the last look. Once may be a passing fault, so it asks again a little later. */
const watchDecision = (id: string, mine: number, waited = 0, refused = 0): void => {
  if (poll) clearTimeout(poll)
  poll = setTimeout(async () => {
    poll = null
    if (busy.value && waited < POLLS_TO_WAIT) return watchDecision(id, mine, waited + 1, refused)
    try {
      const { status } = await getNurseryClaimStatus(id, props.credential as DeviceCredential)
      // Left, or an answer to the confirmation got here first.
      if (mine !== attempt || requestId !== id) return
      offline.value = false
      if (status !== 'confirm' && status !== 'pending') return finish(status)
      // Back to waiting if another device has taken the place of the one that approved.
      step.value = status === 'confirm' ? 'confirm' : 'waiting'
    } catch (cause) {
      if (mine !== attempt || requestId !== id) return
      if (cause instanceof MonitorApiError && [401, 403, 404].includes(cause.status)) {
        if (cause.status !== refused) return watchDecision(id, mine, 0, cause.status)
        refusedTwice.value = cause.status === 401
        return fail(cause.status === 404 ? 'gone' : cause.status === 401 ? 'signedOut' : 'noRights')
      }
      offline.value = true
    }
    watchDecision(id, mine)
  }, refused ? CONFIRM_REFUSAL_MS : POLL_MS)
}

// The last word, and what actually lets the device in (claim_nursery, 0004).
const confirm = async (): Promise<void> => {
  const id = requestId
  if (!props.credential || !id || busy.value) return
  const mine = attempt
  busy.value = true
  error.value = null
  unwanted.value = false
  try {
    const decision = await decideNurseryClaim(id, 'approve', props.credential as DeviceCredential)
    if (mine !== attempt) return
    // Even if a poll heard of the approval first.
    if (decision.status === 'approved') stillOpen.value = decision.disconnected === false
    if (requestId === id && decision.status !== 'confirm') finish(decision.status)
  } catch (cause) {
    if (mine !== attempt || requestId !== id) return
    // The answer got lost, or an earlier one did and this is the second try:
    // look at what happened before calling it a failure.
    const known = await getNurseryClaimStatus(id, props.credential as DeviceCredential).catch(() => null)
    if (mine !== attempt || requestId !== id) return
    if (!known) offline.value = true
    else if (known.status !== 'confirm' && known.status !== 'pending') finish(known.status)
    else error.value = cause instanceof MonitorApiError && cause.status > 0 && cause.status < 500
      ? cause.message
      : 'It was not added. Check the connection and try again.'
  } finally {
    if (mine === attempt) busy.value = false
  }
}

/** Leaves, telling the nursery so it doesn't wait. */
const giveUp = async (): Promise<void> => {
  const id = requestId
  if (!id || !props.credential) return close()
  const credential = props.credential as DeviceCredential
  if (step.value !== 'confirm') {
    // Nothing gets in without this phone's confirmation, so there is nothing to check.
    void takeBack(id, code.value, credential)
    return close()
  }
  if (busy.value) return
  const mine = attempt
  busy.value = true
  error.value = null
  unwanted.value = true
  try {
    await decideNurseryClaim(id, 'reject', credential)
    if (mine === attempt && requestId === id) close()
  } catch {
    if (mine !== attempt || requestId !== id) return
    // An earlier confirmation may have gone through with its answer lost. Never
    // close as if the device was refused without knowing.
    const known = await getNurseryClaimStatus(id, credential).catch(() => null)
    if (mine !== attempt || requestId !== id) return
    if (!known) offline.value = true
    else if (known.status === 'approved') finish('approved')
    else if (known.status === 'rejected' || known.status === 'expired') close()
    else error.value = 'The nursery has not been told yet. It was not added. Check the connection and try again.'
  } finally {
    if (mine === attempt) busy.value = false
  }
}

/** Waits for the iPad, and then for the last word here. */
const carryOn = (request: NonNullable<NurseryClaimResume['request']>, mine: number): void => {
  stopScan()
  error.value = null
  requestId = request.id
  added.value = request.nurseryName
  replacing.value = request.replaces
  fingerprint.value = request.fingerprint
  step.value = request.status === 'confirm' ? 'confirm' : 'waiting'
  watchDecision(request.id, mine)
}

const submit = async (): Promise<void> => {
  const wanted = chosen.value
  const claim = code.value
  if (!props.credential || !claim || !wanted || busy.value) return
  const credential = props.credential as DeviceCredential
  const mine = attempt
  busy.value = true
  askedOther.value = false
  const redeem = () => redeemNurseryClaim(claim, wanted.id ? { replaceNurseryId: wanted.id } : { displayName: wanted.name }, credential)
  const isLost = (cause: unknown): boolean => !(cause instanceof MonitorApiError) || cause.status === 0 || cause.status >= 500
  try {
    await wantAgain(claim)
    if (mine !== attempt) return
    // The answer may have got lost, with the iPad asking already. The same code
    // then finds that same request, and never one from another iPad.
    const request = await redeem().catch((cause: unknown) => {
      if (isLost(cause)) return redeem()
      throw cause
    })
    // Left while the iPad was being asked: it is asking by now.
    if (mine !== attempt) return void takeBack(request.requestId, claim, credential)
    const nurseryName = request.nurseryName ?? wanted.name
    const replaces = request.replaces ?? Boolean(wanted.id)
    // Only a request from before comes with its name.
    askedOther.value = request.nurseryName !== undefined && (replaces !== Boolean(wanted.id) || nurseryName !== wanted.name.replace(/\s+/g, ' '))
    carryOn({ id: request.requestId, nurseryName, fingerprint: request.fingerprint, replaces, status: 'pending' }, mine)
  } catch (cause) {
    if (mine !== attempt) return
    const status = cause instanceof MonitorApiError ? cause.status : 0
    const refused = refusedBy(cause)
    if (refused) return fail(refused)
    if (status === 410) return fail('ranOut')
    // Only the name, or the room, was refused: the code still works.
    step.value = wanted.id ? 'choose' : 'name'
    error.value = status === 404 ? `${wanted.name} isn’t in your family any more. Choose another room.`
      : status > 0 && status < 500 ? (cause as Error).message : 'Could not ask the iPad. Check the connection and try again.'
    chosen.value = accepted.value = null
    if (status === 404) void checkAccess(mine)
  } finally {
    if (mine === attempt) busy.value = false
  }
}

/** Where to look and listen; unknown until the list has it. */
const addedRoom = computed(() => rooms.value.find(item => item.displayName === added.value))

// Closing or reloading the family sheet leaves a request waiting: carry on with it.
onMounted(async () => {
  const mine = attempt
  if (props.startOpen) {
    first.value = props.room ?? null
    step.value = 'scan'
    checking.value = true
  }
  if (!props.credential) return
  const resumed = getUnfinishedNurseryClaim(props.credential as DeviceCredential).catch(() => ({ request: null })).then(({ request }) => {
    if (!request || mine !== attempt || code.value || isTakenBack(request.id)) return
    carryOn(request, mine)
  })
  if (!props.startOpen) return
  await Promise.race([resumed, new Promise(resolve => setTimeout(resolve, CHECK_MS))])
  if (mine === attempt && step.value === 'scan') void scan()
})
onBeforeUnmount(reset)

// What a tap leads to is read out. Not a request found on opening the page.
const heading = ref<HTMLElement | null>(null)
watch(step, async (_now, before) => {
  if (before === 'closed' && requestId) return
  await nextTick()
  heading.value?.focus({ preventScroll: true })
})

const replacedIsOn = computed(() => replacing.value && !nurseries.stale.value && Boolean(addedRoom.value?.online))

defineExpose({ open })
</script>

<template>
  <div class="mt-3" data-testid="nursery-add">
    <button v-if="step === 'closed'" class="control-button w-full" @click="open()">Scan an iPad’s code</button>

    <div v-else class="add" role="group" aria-label="Add or reconnect an iPad">
      <template v-if="step === 'scan'">
        <h3 ref="heading" tabindex="-1" class="add__title">Scan the iPad’s code</h3>
        <p v-if="chosen" class="add__text">For <b>{{ chosen.name }}</b>. <button class="add__inline" @click="chosen = accepted = null">Choose another room</button></p>
        <p class="add__text">On the iPad, tap <b>Set up baby monitor</b> if it offers that. Otherwise open <b>Settings</b>, <b>Baby monitor</b> there and tap <b>Add to an existing family</b>. Its code appears.</p>
        <video v-if="scanning" ref="scanVideo" class="add__camera" muted playsinline aria-label="QR scanner preview" />
        <p v-else-if="checking" class="add__text" role="status">Opening the camera…</p>
        <button v-else class="add__main" @click="scan">Scan the iPad’s code</button>
      </template>

      <SignedOut v-else-if="isOut" :credential="credential" :leave="next => emit('leave', next)" @allowed="letIn" />

      <template v-else-if="step === 'problem'">
        <h3 ref="heading" tabindex="-1" class="add__title">{{ PROBLEMS[problem].title }}</h3>
        <p class="add__text" :role="problem === 'signedOut' ? 'status' : undefined">{{ PROBLEMS[problem].detail }}</p>
        <button v-if="PROBLEMS[problem].button" class="add__main" @click="scan">{{ PROBLEMS[problem].button }}</button>
      </template>

      <template v-else-if="step === 'choose'">
        <h3 ref="heading" tabindex="-1" class="add__title">Which room is this iPad in?</h3>
        <p v-if="scanned" class="add__text">You scanned <b>{{ scanned }}</b>.</p>
        <template v-if="rooms.length">
          <button v-for="item in offRooms" :key="item.id" class="add__room" :disabled="busy" @click="chooseRoom(item)">
            <b>{{ item.displayName }}</b><span class="text-amber-300">{{ presenceLabel(item) }}</span>
          </button>
          <button class="add__room" :disabled="busy" @click="chooseNew"><b>A new room</b><span>You name it next</span></button>
          <p v-if="otherRooms.length" class="add__text mt-1">{{ known ? 'Working now' : 'Working now, or can’t be checked' }}</p>
          <button v-for="item in otherRooms" :key="item.id" class="add__room" :disabled="busy" @click="chooseRoom(item)">
            <b>{{ item.displayName }}</b><span>{{ presenceLabel(item, nurseries.stale.value) }}</span>
          </button>
          <p v-if="busy" class="add__text" role="status">Asking the iPad…</p>
        </template>
        <!-- Without the list, a new room may be one the family has. -->
        <template v-else>
          <p class="add__text" role="alert">Your rooms could not be loaded. Check the connection.</p>
          <button class="add__main" @click="checkAccess(attempt)">Try again</button>
        </template>
      </template>

      <template v-else-if="step === 'sure' && chosen">
        <h3 ref="heading" tabindex="-1" class="add__title">{{ roomIsOn ? `${chosen.name} is working now` : roomIsOff ? `${chosen.name} is off now` : `${chosen.name} may be working now` }}</h3>
        <p v-if="roomIsOff" class="add__text">This iPad can take its place.</p>
        <p v-else class="add__text text-amber-200">{{ roomIsOn ? 'Its iPad would stop, and nobody could watch through it.' : 'RiseLight can’t check it right now. If it is on, its iPad would stop, and nobody could watch through it.' }}</p>
        <button class="add__main" :disabled="busy" @click="chooseAgain">Choose another room</button>
        <button class="add__other" :disabled="busy" @click="replaceIt">{{ busy ? 'Asking the iPad…' : 'Replace its iPad' }}</button>
      </template>

      <form v-else-if="step === 'name'" class="contents" @submit.prevent="nameIt">
        <h3 ref="heading" tabindex="-1" class="add__title">What do you call this room?</h3>
        <label class="add__text" for="nursery-name">This name shows on the iPad and in every alert.</label>
        <input id="nursery-name" v-model="name" class="add__input" maxlength="40" required placeholder="Blue room" autocomplete="off">
        <button type="submit" class="add__main" :disabled="busy || !name.trim()">{{ busy ? 'Asking the iPad…' : 'Continue' }}</button>
        <button type="button" class="add__link" :disabled="busy" @click="chooseAgain">Choose another room</button>
      </form>

      <template v-else-if="step === 'waiting'">
        <h3 ref="heading" tabindex="-1" class="add__title">Now look at the iPad</h3>
        <p class="add__number">{{ fingerprint }}</p>
        <p v-if="askedOther" class="add__text text-amber-200">It was already asked to be in {{ added }}. For another room, tap Stop and scan a new code.</p>
        <p class="add__text">If it shows this number, tap <b>Approve</b> there. Then come back here to confirm.</p>
      </template>

      <div v-else-if="step === 'confirm'" class="contents" data-testid="nursery-confirm">
        <h3 ref="heading" tabindex="-1" class="add__title">Use this iPad for {{ added }}?</h3>
        <p class="add__number">{{ fingerprint }}</p>
        <p v-if="askedOther" class="add__text text-amber-200">It was already asked to be in {{ added }}. For another room, tap Don’t use it and scan a new code.</p>
        <p class="add__text">Confirm only if it’s in front of you and shows this number.</p>
        <p v-if="replacedIsOn" class="add__text text-amber-200">{{ added }} is working now. Its iPad would stop.</p>
        <p class="add__text text-amber-200">{{ replacing ? 'It replaces the device set up there before. It can let in phones now, and remove people, including you, once it has been here for 7 days.' : 'It can let in phones now, and remove people, including you, once it has been here for 7 days.' }}</p>
        <button class="add__main" :disabled="busy" @click="confirm">{{ busy ? 'Adding…' : 'Confirm' }}</button>
      </div>

      <div v-else-if="unwanted" class="contents" role="alert" data-testid="nursery-added-anyway">
        <h3 ref="heading" tabindex="-1" class="add__title">{{ added }} was already {{ replacing ? 'moved to this iPad' : 'added' }}</h3>
        <p class="add__text text-amber-200">Your earlier confirmation went through, so this iPad is in your family. It can let in phones now, and remove people once it has been here for 7 days.</p>
        <p v-if="!replacing" class="add__text">To shut it out, open the list of rooms and tap Remove next to {{ added }}.</p>
        <p v-else class="add__text">To shut it out, remove {{ added }} in the list of rooms. To keep the room, scan another iPad’s code and choose {{ added }}: this one is signed out when you confirm.</p>
      </div>

      <template v-else>
        <h3 ref="heading" tabindex="-1" class="add__title" :class="{ 'text-green-300': connected }">{{ added }} {{ !replacing ? 'is in your family now' : connected ? 'is back' : 'has its new iPad' }}</h3>
        <p v-if="!connected" class="add__text" role="status">Its iPad is still connecting…</p>
        <p class="add__text">Look and listen once before you rely on it. If the iPad asks for the camera, tap <b>Allow</b> there.</p>
        <button v-if="addedRoom" class="add__main" @click="emit('see', { id: addedRoom.id, displayName: addedRoom.displayName })">See {{ added }}</button>
      </template>
      <p v-if="step === 'done' && stillOpen" class="add__text text-amber-200" role="alert" data-testid="nursery-still-open">
        {{ replacing
          ? `The old device could not be disconnected yet. A phone already watching ${added} may keep showing it for up to 15 minutes. Turn the old device’s monitor off, and reopen RiseLight on each phone.`
          : `${added} may take up to 15 minutes to connect. To speed it up, turn its monitor off and on.` }}
      </p>

      <p v-if="error || offline" class="add__text text-red-300" role="alert">{{ error ?? 'No connection. Still checking…' }}</p>
      <button class="add__link" :disabled="step === 'confirm' && busy" @click="giveUp">{{ step === 'done' ? 'Done' : step === 'waiting' ? 'Stop' : step === 'confirm' ? 'Don’t use it' : step === 'problem' && problem === 'noRights' ? 'Back to my rooms' : 'Cancel' }}</button>
    </div>
  </div>
</template>

<style scoped>
.add { @apply flex flex-col gap-3 rounded-xl bg-white/10 p-4 text-center; overflow-wrap: anywhere; }
.add__title { @apply text-lg font-semibold leading-snug outline-none; }
.add__text { @apply text-sm; }
.add__text:not([class*='text-amber']):not([class*='text-red']) { @apply text-white/75; }
.add__number { @apply font-mono text-3xl tracking-widest; }
.add__camera { @apply aspect-square w-full rounded-xl bg-black object-cover; max-height: 60vh; }
.add__room { @apply flex w-full flex-col rounded-xl bg-white/10 px-4 py-2 text-left disabled:opacity-60; min-height: 52px; justify-content: center; }
.add__room span { @apply text-xs; }
.add__room span:not([class]) { @apply text-white/70; }
.add__input { @apply w-full rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-base text-white outline-none focus:border-blue-400; }
.add__main { @apply w-full rounded-full bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-60; min-height: 48px; }
.add__other { @apply w-full rounded-full bg-white/10 px-4 py-2 text-sm text-white disabled:opacity-60; min-height: 48px; }
.add__link { @apply w-full text-sm text-blue-300 disabled:opacity-60; min-height: 44px; }
.add__inline { @apply text-blue-300 underline; min-height: 44px; }
/* On its side the camera comes first, or its picture is below the edge. */
@media (orientation: landscape) and (max-height: 500px) { .add__camera { order: -1; } }
</style>

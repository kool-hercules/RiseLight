import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { DeviceCredential, NurseryClaimState, PairingRequest } from '../types/monitor'
import type { CapturePermission } from '../utils/nurseryStatus'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
import {
  createNurseryClaim, createPairingInvite, decideNurseryClaim, getNurseries, getNurseryClaimState, MonitorApiError
} from '../utils/monitorApi'
import { isMadeUpName, withNurseryName } from '../utils/nurseryNames'
import { isInPersonRequest } from '../utils/pairingSlot'
import { isNurseryInOtherTab } from '../utils/nurseryHere'
import { combineCodes } from '../utils/riseLightCode'
import { getBrowserStorage } from '../utils/safeStorage'
import { clearSetUp, holdSetUp, isAbandoned, isOwnSetUp, markSetUp, readSetUp } from '../utils/setUpMarker'
import { canReadStart, readMonitorOn } from '../utils/startPage'
import { useMonitorCredential } from './useMonitorCredential'
import { useMonitorFamily } from './useMonitorFamily'
import { CONFIRM_REFUSAL_MS } from './useNurseries'
import { useNurseryIdentity } from './useNurseryIdentity'

// Sets this device up as a nursery, from its own screen (NurserySetUp.vue). One
// code does for everything: a phone that has a family puts this device in one of
// its rooms, and a phone that has none starts a new family with it. The phone
// says which. Whoever stands here approves by the number on both screens, and
// putting it in a family takes the phone's confirmation after that.

/** Untouched for this long, the light comes back. */
export const SET_UP_IDLE_MS = 15 * 60_000
const POLL_MS = 2000
/** The family's list is asked for less often: the server looks up who is online for it. */
const FAMILY_EVERY = 2
/** The code goes off the screen this much before it dies. */
const CODE_MARGIN_MS = 5000
/** How long the camera gets to appear in its room before this says it hasn't. */
const CAMERA_TIMEOUT_MS = 30_000
const CHECKING = 'No answer from the server. Checking whether the approval went through…'
const NOT_THROUGH = 'The approval did not go through. Check the connection and approve again.'
const CHECKING_ACCESS = 'Checking this device’s access…'
const ACCESS_ENDED = 'This device’s access has ended. Close this, then open Settings > Baby monitor.'

export type SetUpStep =
  | 'closed'
  /** The browser is asked for the camera and microphone. */
  | 'camera'
  | 'blocked'
  | 'making'
  | 'code'
  /** No code could be made. */
  | 'failed'
  /** A phone wants this device for one of its family's rooms. */
  | 'join'
  /** A phone without a family wants to start one here. */
  | 'first'
  | 'approving'
  /** Approved here, and that phone has the last word. */
  | 'confirm'
  | 'connected'

export interface SetUpOptions {
  /** The settings and this device's identity have been read. */
  ready: Readonly<Ref<boolean>>
  enabled: Readonly<Ref<boolean>>
  /** Saves it too, also where this page has it like that already. */
  setEnabled: (enabled: boolean) => void
  publisher: {
    capture: Readonly<Ref<CapturePermission>>
    asking: Readonly<Ref<boolean>>
    failed: Readonly<Ref<boolean>>
    allowCapture: () => Promise<void>
  }
}

export const useNurserySetUp = ({ ready, enabled, setEnabled, publisher }: SetUpOptions) => {
  const credentials = useMonitorCredential()
  const identity = useNurseryIdentity()
  const family = useMonitorFamily()

  const step = ref<SetUpStep>('closed')
  const qr = ref<string | null>(null)
  const claim = ref<NurseryClaimState['pending']>(null)
  const first = ref<PairingRequest | null>(null)
  const deciding = ref(false)
  const error = ref<string | null>(null)
  /** What became of the last request, beside the next code. */
  const note = ref<string | null>(null)
  /** Cancelled here, so finding that it joined anyway is news. */
  const cancelledLate = ref(false)
  const offline = ref(false)
  const camera = ref<'checking' | 'live' | 'missing'>('checking')
  const isOpen = computed(() => step.value !== 'closed')
  /** What parents call this room. Null while it only has the name it gave itself. */
  const roomName = computed(() => {
    const name = identity.name.value
    return name && !isMadeUpName(name) ? name : null
  })

  /** Made for a code and given back, on this page. Each new one costs the server a family. */
  let spare: DeviceCredential | null = null
  let disposed = false
  /** Bumped when the screen is left, so that late answers are dropped. */
  let visit = 0
  /**
   * The monitor was off, and goes off again if nothing comes of this. One that
   * was on before is a nursery that lost its setup: its warning is true, and stays.
   */
  let turnedOn = false
  /** Loaded in the middle of a set-up, and not known yet whether an approval is still open. */
  let resuming = false
  /** The camera can only be asked for once this is a nursery. */
  let askLater = false
  let looks = 0
  let decisions = 0
  /** Starting a family was approved here, and the answer isn't in: the phone may be linked already. */
  let maybeLinked = false
  /** How often in a row the server has refused this device. Once may be a passing fault. */
  let refusals = 0
  let codeEnds = 0
  let poll: ReturnType<typeof setTimeout> | null = null
  let ticker: ReturnType<typeof setInterval> | null = null
  let idle: ReturnType<typeof setTimeout> | null = null

  const wait = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds))
  const refusal = (cause: unknown): MonitorApiError | null =>
    cause instanceof MonitorApiError && cause.status > 0 && cause.status < 500 ? cause : null
  const current = (): DeviceCredential | null => {
    const credential = credentials.credential.value as DeviceCredential | null
    return credential?.role === 'monitor' ? credential : null
  }

  const stopTicker = (): void => {
    if (ticker) clearInterval(ticker)
    ticker = null
  }
  const stopPolling = (): void => {
    if (poll) clearTimeout(poll)
    poll = null
  }
  /** Somebody is here. */
  const touch = (): void => {
    if (idle) clearTimeout(idle)
    idle = isOpen.value ? setTimeout(() => close(), SET_UP_IDLE_MS) : null
    if (turnedOn && isOwnSetUp(readSetUp())) markSetUp(true)
  }

  let release: (() => void) | null = null
  /** Only with a note of it stored, or a page loaded in the middle would leave it on. False without. */
  const turnOn = (): boolean => {
    // Another tab has finished setting this device up, or somebody switched it
    // on there: this page only hasn't heard, and has nothing to undo.
    if (!readSetUp() && readMonitorOn(getBrowserStorage())) {
      setEnabled(true)
      return true
    }
    if (!markSetUp(true)) return false
    release ??= holdSetUp()
    stopFollowing()
    turnedOn = true
    setEnabled(true)
    return true
  }
  const letGo = (): void => {
    turnedOn = false
    release?.()
    release = null
  }
  // Off again, by whoever: from here on it is only on if somebody wants it to be.
  watch(enabled, on => {
    if (on) return
    stopFollowing()
    if (!turnedOn) return
    turnedOn = false
    markSetUp(false)
  }, { flush: 'sync' })

  // Off the screen, an approved request is still watched until it is over, so
  // the camera moves to its new room the moment the phone confirms.
  const watched = (): boolean => ['code', 'join', 'first', 'confirm'].includes(step.value) || (step.value === 'closed' && (claim.value?.approvedHere === true || maybeLinked || resuming))

  const close = (): void => {
    visit++
    if (idle) clearTimeout(idle)
    idle = null
    stopTicker()
    qr.value = null
    error.value = note.value = null
    first.value = null
    offline.value = deciding.value = false
    step.value = 'closed'
    if (claim.value?.approvedHere || maybeLinked) {
      if (!poll) look()
      return
    }
    claim.value = null
    leave()
  }
  const leave = (): void => {
    stopPolling()
    maybeLinked = resuming = false
    identity.setJoinOnScreen(false)
    // Another tab's to undo, and it still may.
    if (following) return letGo()
    const marker = readSetUp()
    if (turnedOn && !isOwnSetUp(marker) && canReadStart(getBrowserStorage())) {
      // Another tab has taken it over, or finished it.
      letGo()
      return void followSetUp()
    }
    if (turnedOn) setEnabled(false)
    if (isOwnSetUp(marker)) clearSetUp()
    letGo()
    void discard()
  }

  /**
   * An identity made only to show a code goes with the set-up: left behind, it
   * would make this a nursery nobody asked for. No phone can be linked to it, as
   * that takes an approval here, and one that is still open keeps this from
   * being called. The next try on this page uses it again.
   */
  let discarding: Promise<void> | null = null
  const discard = (): Promise<void> => {
    discarding ??= (async () => {
      const mine = visit
      const credential = current()
      if (!credential || !identity.unfinished.value) return
      // Another tab may be showing this identity's code.
      if (await isNurseryInOtherTab()) return
      identity.recheckUnfinished()
      if (disposed || mine !== visit || isOpen.value || readSetUp() || !identity.unfinished.value || hasPhone()) return
      if (current()?.deviceId !== credential.deviceId) return
      await credentials.clear()
      identity.setUnfinished(false)
      family.forget()
      spare = credential
    })().catch(() => undefined).finally(() => { discarding = null })
    return discarding
  }

  /** Linked, or moved: says whether parents can really reach the camera. */
  const checkCamera = async (): Promise<void> => {
    const mine = visit
    camera.value = 'checking'
    const until = Date.now() + CAMERA_TIMEOUT_MS
    while (!disposed && mine === visit && Date.now() < until) {
      const credential = current()
      if (!credential) return
      const list = await getNurseries(credential).catch(() => null)
      if (disposed || mine !== visit) return
      if (list?.nurseries.some(item => item.id === credential.monitorId && item.online)) {
        camera.value = 'live'
        return
      }
      await wait(POLL_MS)
    }
    if (mine === visit) camera.value = 'missing'
  }

  const connected = (): void => {
    const shown = step.value !== 'closed'
    stopTicker()
    stopPolling()
    qr.value = null
    claim.value = null
    first.value = null
    error.value = note.value = null
    offline.value = maybeLinked = false
    identity.setUnfinished(false)
    // Another tab may have saved it as off, whatever this page has.
    setEnabled(true)
    stopFollowing()
    clearSetUp()
    letGo()
    if (!shown) return leave()
    if (askLater) void publisher.allowCapture()
    askLater = false
    step.value = 'connected'
    touch()
    void checkCamera()
  }

  // The device keeps its ID and secret, so it already belongs to the new family
  // on the server. Saving the new IDs makes the publisher move to the new room.
  const adopt = async (state: NurseryClaimState): Promise<void> => {
    const credential = current()
    if (!credential) return
    try {
      await credentials.save({ ...credential, householdId: state.householdId, monitorId: state.nursery.id })
    } catch {
      // The next launch still works with what is stored; only this session
      // may need a nudge to change rooms, which checkCamera notices.
    }
    identity.setUnfinished(false)
    identity.heard(state.nursery, true)
    connected()
  }

  const hasPhone = (): boolean => family.devices.value.some(device => device.role !== 'monitor' && !device.revokedAt)
  // A family with a phone is a nursery somebody meant to have, however this was left.
  watch([family.devices, identity.unfinished], () => { if (identity.unfinished.value && hasPhone()) identity.setUnfinished(false) })

  /** What the server knows of this device: whether it has moved, and who is asking. */
  type Found = 'moved' | 'asked' | 'nobody' | 'stale'
  const sync = async (withFamily = true): Promise<Found> => {
    const credential = current()
    if (!credential) return 'nobody'
    const mine = visit
    // An answer given here meanwhile says more than what was asked before it.
    const before = decisions
    const state = await getNurseryClaimState(credential)
    if (disposed || current()?.deviceId !== credential.deviceId) return 'nobody'
    if (state.householdId !== credential.householdId || state.nursery.id !== credential.monitorId) {
      await adopt(state)
      return 'moved'
    }
    if (before !== decisions || (mine !== visit && step.value !== 'closed')) return 'stale'
    // A question on screen never turns into another one under somebody's finger:
    // it stays, or the screen with the code comes between.
    const asked = step.value === 'first' ? first.value : null
    if (['join', 'confirm'].includes(step.value) && state.pending?.id !== claim.value?.id) {
      claim.value = null
      return 'nobody'
    }
    claim.value = state.pending
    if (state.pending && step.value !== 'closed' && !asked) {
      show(state.pending.approvedHere ? 'confirm' : 'join')
      return 'asked'
    }
    if (step.value === 'closed' ? !maybeLinked : !withFamily && step.value !== 'first') return state.pending ? 'asked' : 'nobody'
    // Once a phone is linked, the list ends "unfinished" by itself.
    const wasUnfinished = identity.unfinished.value
    const loaded = await family.refresh()
    if (disposed || mine !== visit || before !== decisions) return 'stale'
    if (!loaded) {
      if (maybeLinked || step.value === 'first') throw new Error('The family’s list did not load')
      return 'nobody'
    }
    if (hasPhone() && (maybeLinked || asked || wasUnfinished)) {
      connected()
      return 'moved'
    }
    maybeLinked = false
    // It has a family, and another phone for that is approved in Settings.
    if (step.value === 'closed' || hasPhone()) return 'nobody'
    if (asked) return family.pending.value.some(request => request.id === asked.id) ? 'asked' : 'nobody'
    first.value = family.pending.value.find(isInPersonRequest) as PairingRequest | undefined ?? null
    if (!first.value) return 'nobody'
    show('first')
    return 'asked'
  }

  const show = (next: SetUpStep): void => {
    if (step.value === next) return
    // Whatever was said is about the screen before.
    error.value = note.value = null
    stopTicker()
    qr.value = null
    step.value = next
    touch()
  }

  const look = (after = POLL_MS): void => {
    stopPolling()
    poll = setTimeout(async () => {
      poll = null
      const mine = visit
      const before = step.value
      if (!deciding.value) {
        try {
          const found = await sync(looks++ % FAMILY_EVERY === 0)
          if (disposed) return
          offline.value = resuming = false
          refusals = 0
          if (found === 'moved') return
          if (mine === visit && found === 'nobody' && step.value === before && ['join', 'first', 'confirm'].includes(before)) {
            void newCode('That phone is no longer asking. Nothing has changed.')
            return
          }
          if (found === 'asked' && error.value === CHECKING) error.value = NOT_THROUGH
        } catch (cause) {
          if (disposed) return
          if (refusal(cause)?.status !== 401) refusals = 0
          else if (++refusals > 1) {
            if (step.value !== 'closed') return fail(ACCESS_ENDED)
            claim.value = null
            maybeLinked = resuming = false
          }
          // Nobody knows for how long: it goes on again if it turns out to be linked.
          if (resuming && turnedOn) setEnabled(false)
          offline.value = mine === visit && step.value !== 'closed'
        }
      }
      if (watched()) look()
      else if (step.value === 'closed') leave()
    }, after)
  }

  const fail = (message: string): void => {
    stopTicker()
    stopPolling()
    qr.value = null
    offline.value = false
    note.value = null
    error.value = message
    step.value = 'failed'
    touch()
  }

  /** This device needs an identity to show a code. That alone makes no nursery anybody meant to have. */
  let identifying: Promise<unknown> | null = null
  const identify = async (): Promise<void> => {
    await discarding
    if (current()) return
    if (spare) {
      const undo = identity.beginUnfinished(spare.deviceId)
      try {
        await credentials.save(spare)
        return
      } catch (cause) {
        undo()
        throw cause
      }
    }
    // Cancelled and opened again while the first is still being made.
    identifying ??= family.initialize().then(made => { if (!made) identity.recheckUnfinished() }).finally(() => { identifying = null })
    await identifying
  }

  /**
   * The next code. A new one turns down whoever used the last, so this looks
   * first, and never while the last one could still be scanned.
   */
  const newCode = async (say: string | null = null): Promise<void> => {
    const mine = visit
    stopTicker()
    stopPolling()
    qr.value = null
    error.value = null
    note.value = say
    step.value = 'making'
    const left = (): boolean => disposed || mine !== visit
    try {
      await identify()
      // It arrived after Cancel.
      if (left() && !isOpen.value && !claim.value?.approvedHere && !maybeLinked) void discard()
      if (left()) return
      const found = await sync()
      if (left() || found === 'moved') return
      if (found === 'asked') {
        refusals = 0
        return look()
      }
      const credential = current()
      if (!credential) throw new Error('This is not a nursery device')
      const forFamily = await createNurseryClaim(credential)
      if (left()) return
      const receivedAt = Date.now()
      const forPhone = await createPairingInvite(credential)
      if (left()) return
      const { default: QRCode } = await import('qrcode')
      const image = await QRCode.toDataURL(
        withNurseryName(combineCodes(forPhone.qrPayload, forFamily.claim), roomName.value), { width: 480, margin: 2 })
      if (left()) return
      // The first of the two to die. Counted from here, whatever this device's clock says.
      codeEnds = receivedAt + forFamily.expiresInSeconds * 1000
      qr.value = image
      step.value = 'code'
      refusals = 0
      ticker = setInterval(tick, 1000)
      looks = 0
      look()
    } catch (cause) {
      if (left()) return
      if (refusal(cause)?.status !== 401) refusals = 0
      else if (++refusals < 2) {
        await wait(CONFIRM_REFUSAL_MS)
        return left() ? undefined : newCode(say)
      }
      fail(cause instanceof AlreadyInFamilyError
        ? 'This browser was linked as a parent’s phone in another tab. Reload this page.'
        : refusal(cause)?.status === 401 ? ACCESS_ENDED : refusal(cause)?.message ?? 'Could not make a code. Check the connection and try again.')
    }
  }
  const tick = (): void => {
    if (step.value !== 'code') return stopTicker()
    const left = codeEnds - Date.now()
    if (left <= CODE_MARGIN_MS) qr.value = null
    if (left <= 0) void newCode(note.value)
  }

  const works = computed(() => ['ready', 'unsure'].includes(publisher.capture.value) && !publisher.failed.value && !publisher.asking.value)
  const broken = computed(() => !publisher.asking.value && (publisher.capture.value === 'blocked' || publisher.failed.value))
  /** While somebody is here to tap Allow. */
  const askForCamera = async (): Promise<void> => {
    const mine = visit
    error.value = null
    step.value = 'camera'
    touch()
    if (!enabled.value && !turnOn()) {
      askLater = true
      return newCode()
    }
    await publisher.allowCapture()
    if (mine !== visit || step.value !== 'camera') return
    settled()
    const stop = watch([works, broken, step], () => {
      if (mine === visit && step.value === 'camera') settled()
      if (mine !== visit || step.value !== 'camera') stop()
    })
  }
  const settled = (): void => {
    if (broken.value) {
      step.value = 'blocked'
      touch()
    } else if (works.value) void newCode()
  }

  const open = async (): Promise<void> => {
    if (isOpen.value) return
    const role = credentials.credential.value?.role
    if (role && role !== 'monitor') return
    visit++
    resumed = true
    resuming = askLater = false
    cancelledLate.value = false
    camera.value = 'checking'
    identity.setJoinOnScreen(true)
    if (publisher.capture.value === 'ready' && !publisher.failed.value && enabled.value) {
      step.value = 'making'
      touch()
      await newCode()
    } else await askForCamera()
  }

  // Another tab is setting this device up. What it did to the monitor is its own
  // to undo, until it is closed: then this page does that.
  let following: symbol | null = null
  const stopFollowing = (): void => { following = null }
  const followSetUp = async (): Promise<void> => {
    if (following) return
    const mine = following = Symbol('following')
    const over = (): boolean => disposed || following !== mine
    for (let marker = readSetUp(); marker; marker = readSetUp()) {
      const abandoned = await isAbandoned(marker)
      if (over()) return
      if (abandoned) {
        stopFollowing()
        return pickUp(marker.on)
      }
      await wait(POLL_MS)
      if (over()) return
    }
    stopFollowing()
    // It is through, or was left: either way it saved how the monitor is now.
    const storage = getBrowserStorage()
    if (enabled.value && canReadStart(storage) && !readMonitorOn(storage)) setEnabled(false)
  }

  // The page may have been closed or reloaded in the middle of a set-up. Then a
  // monitor that it switched on goes off again, unless a phone may still finish it.
  let resumed = false
  const pickUp = (on: boolean): void => {
    turnedOn = on && enabled.value
    // Nothing more can be noted here: back to how it was, right away.
    if (markSetUp(turnedOn)) release ??= holdSetUp()
    else {
      clearSetUp()
      if (turnedOn) setEnabled(false)
    }
    if (isOpen.value) return
    if (!current()) return leave()
    resumed = true
    lookAround()
  }
  const lookAround = (): void => {
    identity.setJoinOnScreen(true)
    resuming = true
    maybeLinked = identity.unfinished.value
    look(0)
  }
  const resume = (): void => {
    if (resumed || !ready.value) return
    if (readSetUp()) return void followSetUp()
    if (!current()) return
    resumed = true
    if (identity.unfinished.value) lookAround()
  }
  watch([ready, () => current()?.deviceId], resume, { immediate: true })

  /** Asks until the server says what became of an approval, and never guesses. */
  const settle = async (refused?: string): Promise<void> => {
    const mine = visit
    if (refusals) {
      error.value = CHECKING_ACCESS
      await wait(CONFIRM_REFUSAL_MS)
    }
    while (!disposed && mine === visit) {
      try {
        const found = await sync(false)
        refusals = 0
        if (found === 'moved' || mine !== visit) return
        if (found === 'nobody') return void newCode(refused ?? 'That phone is no longer asking. Nothing has changed.')
        if (step.value !== 'confirm') error.value = NOT_THROUGH
        return look()
      } catch (cause) {
        if (mine !== visit) return
        const denied = refusal(cause)?.status === 401
        refusals = denied ? refusals + 1 : 0
        if (refusals > 1) {
          claim.value = null
          return fail(ACCESS_ENDED)
        }
        error.value = denied ? CHECKING_ACCESS : CHECKING
        await wait(denied ? CONFIRM_REFUSAL_MS : POLL_MS)
      }
    }
  }

  const decideJoin = async (action: 'approve' | 'reject'): Promise<void> => {
    const credential = current()
    const request = claim.value
    if (!credential || !request || deciding.value) return
    const mine = visit
    const confirming = step.value === 'confirm'
    decisions++
    deciding.value = true
    error.value = null
    cancelledLate.value = action === 'reject' && confirming
    stopPolling()
    if (action === 'approve') step.value = 'approving'
    try {
      const result = await decideNurseryClaim(request.id, action, credential)
      if (result.status === 'confirm') {
        // Nothing has moved yet: the poll sees it when the phone confirms.
        claim.value = { ...request, approvedHere: true }
        if (mine === visit) show('confirm')
        look()
      } else if (mine === visit) {
        claim.value = null
        void newCode('Turned down. Nothing has changed.')
      }
    } catch (cause) {
      if (mine !== visit) return
      const refused = refusal(cause)
      if (action === 'reject') {
        // Too late if the phone has just confirmed: say where this device is
        // now, not that the request is gone.
        const found = await sync().catch(() => null)
        if (found === 'moved' || mine !== visit) return
        if (found === 'nobody') return void newCode('Turned down. Nothing has changed.')
        error.value = 'Could not turn it down. Check the connection and try again.'
        look()
      } else if (!refused || refused.status === 404 || refused.status === 401) {
        // The answer got lost, or an earlier one did and the phone has confirmed
        // since: "no longer waiting" can mean it worked.
        refusals = refused?.status === 401 ? refusals + 1 : 0
        await settle(refused?.status === 404 ? refused.message : undefined)
      } else {
        claim.value = null
        fail(refused.message)
      }
    } finally {
      if (mine === visit) deciding.value = false
    }
  }

  const decideFirst = async (action: 'approve' | 'reject'): Promise<void> => {
    const request = first.value
    if (!request || deciding.value) return
    const mine = visit
    decisions++
    deciding.value = true
    error.value = null
    stopPolling()
    if (action === 'approve') {
      step.value = 'approving'
      maybeLinked = true
    }
    try {
      const done = await family.decide(request.id, action)
      if (mine !== visit) {
        // Left meanwhile, but it is a nursery with a phone now.
        if (done && action === 'approve') connected()
        return
      }
      if (done && action === 'approve') return connected()
      if (done) return void newCode('Turned down. Nothing has changed.')
      // The answer may have been lost: only the family's own list says.
      step.value = 'first'
      const found = await sync().catch(() => null)
      if (found === 'moved' || mine !== visit) return
      if (found === 'nobody') return void newCode('That phone is no longer asking. Nothing has changed.')
      error.value = found === null && action === 'approve' ? CHECKING
        : action === 'approve' ? NOT_THROUGH : 'Could not turn it down. Check the connection and try again.'
      look()
    } finally {
      if (mine === visit) deciding.value = false
    }
  }
  const decide = (action: 'approve' | 'reject'): Promise<void> => first.value ? decideFirst(action) : decideJoin(action)

  onBeforeUnmount(() => {
    disposed = true
    release?.()
    if (idle) clearTimeout(idle)
    stopTicker()
    stopPolling()
    identity.setJoinOnScreen(false)
  })

  return {
    step, qr, claim, first, deciding, error, note, offline, cancelledLate, camera, roomName, isOpen, broken,
    open, close, touch, decide, checkCamera,
    tryCamera: askForCamera,
    withoutCamera: () => newCode(),
    tryAgain: () => newCode()
  }
}
export type NurserySetUp = ReturnType<typeof useNurserySetUp>

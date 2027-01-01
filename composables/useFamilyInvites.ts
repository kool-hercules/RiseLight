import { computed, onBeforeUnmount, onMounted, reactive, readonly, ref, watch } from 'vue'
import type { CreatedFamilyInvite, CreateFamilyInvite, FamilyInvitesResponse } from '../types/monitor'
import { cancelFamilyInvite, createFamilyInvite, decidePairing, getFamilyInvites, MonitorApiError } from '../utils/monitorApi'
import { createCallGate } from '../utils/callGate'
import { pollDelay } from '../utils/pollPace'
import { QUARTER_MS, untilSharedMoment } from '../utils/sharedMinute'
import { useCodeEntry } from './useCodeEntry'
import { useMonitorCredential } from './useMonitorCredential'
import { isPageSeen, onPageSeen } from '../utils/pictureWindow'

// Invites and waiting requests as a parent's phone sees them. Shared by the
// monitor page (the badge), its family sheet and settings.

const data = ref<FamilyInvitesResponse | null>(null)
const created = ref<CreatedFamilyInvite | null>(null)
const creating = ref(false)
const error = ref<string | null>(null)
const working = reactive(new Set<string>())
// Bumped by forget(), so an answer for a family this phone just left is dropped.
let generation = 0
/** Every timed look goes through this, however many components keep the list fresh. */
const gate = createCallGate(50)

const forget = (): void => {
  generation += 1
  gate.reset()
  data.value = null
  created.value = null
  creating.value = false
  error.value = null
  working.clear()
}

const messageOf = (cause: unknown, fallback: string): string => {
  if (cause instanceof MonitorApiError && cause.status === 429) return 'That’s a lot of invitations. Try again later.'
  return cause instanceof MonitorApiError && cause.status > 0 ? cause.message : fallback
}

/** While the family screen is open someone may be waiting beside you. Slower once it has been left open. */
export const OPEN_POLL_MS = 8_000
/**
 * Behind the video this only feeds the badge that says someone is waiting for
 * approval. So look rarely, and only while an invite is out: the page also
 * looks when it is opened, and on coming back from sending the invite. Each
 * look needs the server's database, so at the quarters of an hour, when the
 * list of nurseries does too (nurseryPass.ts).
 */
export const BACKGROUND_POLL_MS = QUARTER_MS

export const useFamilyInvites = () => {
  const credentials = useMonitorCredential()

  const refresh = async (): Promise<void> => {
    const credential = credentials.credential.value
    if (!credential || credential.role === 'monitor') return
    const current = generation
    try {
      const response = await getFamilyInvites(credential)
      if (current !== generation) return
      data.value = response
      // The link on screen was used or cancelled: take it down.
      const shown = created.value && response.invites.find(invite => invite.id === created.value?.id)
      if (shown && shown.status !== 'active') created.value = null
    } catch (cause) {
      if (current === generation && !data.value) error.value = messageOf(cause, 'Couldn’t load your family. Check your connection.')
    }
  }

  const create = async (invite: CreateFamilyInvite): Promise<boolean> => {
    const credential = credentials.credential.value
    if (!credential || creating.value) return false
    const current = generation
    creating.value = true
    error.value = null
    try {
      const response = await createFamilyInvite(invite, credential)
      if (current !== generation) return false
      created.value = response
    } catch (cause) {
      if (current === generation) error.value = messageOf(cause, 'Couldn’t make an invitation. Check your connection.')
      return false
    } finally {
      if (current === generation) creating.value = false
    }
    void refresh()
    return true
  }

  // Cancel, approve and turn down: one at a time per item, then reload.
  const act = async (id: string, run: () => Promise<unknown>, fallback: string, fail = (message: string): void => { error.value = message }): Promise<boolean> => {
    if (working.has(id)) return false
    const current = generation
    working.add(id)
    error.value = null
    let done = true
    try {
      await run()
    } catch (cause) {
      done = false
      if (current === generation) fail(messageOf(cause, fallback))
    }
    // Reload after a failure too: it usually means someone else got there first.
    await refresh()
    working.delete(id)
    return done && current === generation
  }

  const cancel = (id: string): Promise<boolean> => act(
    id,
    () => cancelFamilyInvite(id, credentials.credential.value!),
    'Couldn’t cancel that invitation. Check your connection.'
  )

  /** With a code, a failure is shown on that request's card instead of in `error`. */
  const decide = (id: string, action: 'approve' | 'reject', code?: string): Promise<boolean> => act(
    id,
    () => decidePairing(id, action, credentials.credential.value!, code),
    'Couldn’t send your answer. Check your connection.',
    code === undefined ? undefined : message => useCodeEntry().fail(id, message)
  )

  return {
    data: readonly(data),
    created: readonly(created),
    creating: readonly(creating),
    error: readonly(error),
    isWorking: (id: string): boolean => working.has(id),
    /** Requests this person can answer; the badge counts these. */
    waitingCount: computed(() => data.value?.pending.filter(request => request.canDecide).length ?? 0),
    hasOpenInvite: computed(() => data.value?.invites.some(invite => invite.status === 'active' || invite.status === 'requested') ?? false),
    refresh,
    create,
    cancel,
    decide,
    dismissCreated: (): void => { created.value = null },
    forget
  }
}

/** Keeps the shared list fresh while the calling component is mounted and the page is visible. */
export const useFamilyInvitesPolling = (options: { open: boolean }): void => {
  const invites = useFamilyInvites()
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  let quickSince = Date.now()
  let stopSeen: (() => void) | null = null

  const stop = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  const next = (): void => {
    stop()
    if (disposed || !isPageSeen()) return
    timer = setTimeout(() => {
      if (options.open || invites.hasOpenInvite.value) void look(false)
      else next()
    }, Math.max(gate.wait(), options.open ? pollDelay(quickSince, OPEN_POLL_MS) : untilSharedMoment(BACKGROUND_POLL_MS)))
  }
  // `now`: somebody opened this or came back to it.
  const look = async (now = true): Promise<void> => {
    stop()
    const wait = gate.wait(now ? 'event' : 'timer')
    if (!wait) await gate.run(invites.refresh).catch(() => undefined)
    // One that has just started, for another component, answers this too.
    else if (now && !gate.isBusy() && !disposed && isPageSeen()) {
      timer = setTimeout(() => { void look() }, wait)
      return
    }
    next()
  }
  const onVisibility = (): void => {
    quickSince = Date.now()
    if (isPageSeen()) {
      gate.show()
      void look()
    } else {
      gate.hide()
      stop()
    }
  }
  // An invite was just made, and whoever it is for may answer at once.
  watch(invites.created, invite => {
    if (!invite || disposed) return
    quickSince = Date.now()
    next()
  })
  // The credential loads after mount, and changes when this phone joins or leaves.
  watch(useMonitorCredential().credential, credential => { if (credential && !disposed) void look() })
  onMounted(() => {
    stopSeen = onPageSeen(onVisibility)
    void look()
  })
  onBeforeUnmount(() => {
    disposed = true
    stop()
    stopSeen?.()
  })
}

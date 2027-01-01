import { computed, onScopeDispose, reactive, readonly, ref } from 'vue'
import type { CaptureKind, Copy } from '../utils/nurseryCapture'
import type { Notice } from '../utils/roomNotice/noticeLimits'
import type { NoticeChoice, NoticesHere } from '../utils/roomNotice/noticeSign'
import { createRoomNotice, type NoticeState, type RoomNotice } from '../utils/roomNotice/roomNotice'
import type { Told } from '../utils/roomNotice/sendNotice'
import type { NoticesReport } from '../utils/roomNotice/noticeReport'
import { getBrowserStorage, safeRemoveItem, safeSetItem } from '../utils/safeStorage'

/** How often it looks whether something it needs can be opened, while it needs it. */
const LOOK_EVERY_MS = 5_000
const FIRST_RETRY_MS = 15_000
const LONGEST_RETRY_MS = 10 * 60_000
/** One that stops sooner than this didn't really work: tried less and less often, like one that won't open. */
const WORKED_MS = 60_000
/** Our server counts an hour back. */
const FULL_FOR_MS = 60 * 60_000

/** Until storage says whether it was turned off here, nothing is on. */
const READ_AGAIN_MS = 1_000

/** Turned off by hand on this device. Outlives a reload, and whatever phones choose. */
export const OFF_HERE_STORAGE_KEY = 'riselight-room-notices-off-v1'
/** Null while storage gives no answer. One look: a second could fail where the first didn't, and "no answer" would become "on". */
const readOffHere = (): boolean | null => {
  try {
    const storage = getBrowserStorage()
    return storage && storage.getItem(OFF_HERE_STORAGE_KEY) !== null
  } catch {
    return null
  }
}
const saveOffHere = (off: boolean): boolean =>
  off ? safeSetItem(getBrowserStorage(), OFF_HERE_STORAGE_KEY, '1') : safeRemoveItem(getBrowserStorage(), OFF_HERE_STORAGE_KEY)

/**
 * Listens to and looks at this nursery's room for phones that want to be told, on
 * copies of the camera and microphone that useMonitorPublisher owns. Keeps on only
 * what a phone chose, and opens nothing where the browser could ask.
 */
export const useRoomNotices = (options: {
  /** Whether it may have the camera and microphone at all now. */
  mayRun: () => boolean
  /** Whether opening this one is sure not to put a question on the screen. */
  mayOpen: (kind: CaptureKind) => Promise<boolean>
  borrow: (kind: CaptureKind, gone: (renewed: boolean) => void) => Promise<Copy>
  watched: () => boolean
  /** A parent talks to the room through this iPad. */
  ownVoice: () => boolean
  tell: (notice: Notice) => Promise<Told>
}) => {
  /** What phones want, and whether somebody here turned it off for all of them. Not known yet keeps it off too. */
  const wanted = ref<NoticeChoice>('off')
  const offHere = ref(readOffHere())
  /** That could not be stored, so a reload ends it. */
  const offForgotten = ref(false)
  const choice = computed<NoticeChoice>(() => offHere.value === false ? wanted.value : 'off')
  /** Nobody can say any more what phones want. */
  const stopped = ref(false)
  const full = ref(false)
  let fullTimer: ReturnType<typeof setTimeout> | undefined
  const given = reactive<NoticeState>({ hears: null, sees: null })
  const on = reactive({ audio: false, video: false })
  /** It wouldn't open, stopped by itself or gave nothing, and hasn't really been heard or seen since: opening alone proves nothing. */
  const trouble = reactive({ audio: false, video: false })
  /** It could put a question on the screen, so it was left alone. */
  const held = reactive({ audio: false, video: false })
  const copies: Partial<Record<CaptureKind, Copy>> = {}
  let opening = false
  const retry = { audio: { count: 0, at: 0 }, video: { count: 0, at: 0 } }
  let own: RoomNotice | null = null
  let timer: ReturnType<typeof setInterval> | null = null

  const wants = (kind: CaptureKind): boolean => choice.value === 'sound and movement' || (choice.value === 'sound' && kind === 'audio')
  const mayHave = (kind: CaptureKind): boolean => wants(kind) && options.mayRun()

  const giveBack = (kind: CaptureKind): void => {
    // First: what it says of one that was just turned off is no trouble.
    on[kind] = false
    own?.use(kind, null)
    copies[kind]?.giveBack()
    copies[kind] = undefined
  }

  const heard = (state: NoticeState): void => {
    Object.assign(given, state)
    for (const [kind, gives] of [['audio', state.hears], ['video', state.sees]] as const) {
      if (on[kind] && gives !== null) trouble[kind] = gives === false
    }
  }

  const postpone = (kind: CaptureKind): void => {
    const { count } = retry[kind]
    retry[kind] = { count: count + 1, at: performance.now() + Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** count) }
  }

  const open = async (kind: CaptureKind): Promise<void> => {
    if (!mayHave(kind) || copies[kind] || performance.now() < retry[kind].at) return
    try {
      held[kind] = !await options.mayOpen(kind)
      if (held[kind] || !mayHave(kind)) return
      let ended = false
      const from = performance.now()
      const copy = await options.borrow(kind, renewed => {
        ended = true
        giveBack(kind)
        // Another camera chosen here is no trouble.
        if (!renewed && mayHave(kind)) trouble[kind] = true
        if (performance.now() - from < WORKED_MS) postpone(kind)
        else retry[kind] = { count: 0, at: 0 }
      })
      if (ended || !mayHave(kind)) return copy.giveBack()
      copies[kind] = copy
      own?.use(kind, copy.track)
      on[kind] = true
    } catch {
      giveBack(kind)
      if (!mayHave(kind)) return
      trouble[kind] = true
      postpone(kind)
    }
  }

  const look = (): void => {
    for (const kind of ['audio', 'video'] as const) if (!mayHave(kind) && copies[kind]) giveBack(kind)
    if (opening || !mayHave('audio')) return
    opening = true
    // The microphone first, and one at a time, as for a phone that watches.
    void open('audio').then(() => open('video')).finally(() => { opening = false })
  }

  const apply = (): void => {
    for (const kind of ['audio', 'video'] as const) if (!wants(kind)) trouble[kind] = held[kind] = false
    if (choice.value === 'off') {
      if (timer) clearInterval(timer)
      timer = null
      look()
      own?.stop()
      own = null
      return
    }
    own ??= createRoomNotice({ watched: options.watched, ownVoice: options.ownVoice, tell: options.tell, onState: heard })
    timer ??= setInterval(look, LOOK_EVERY_MS)
    look()
  }

  const choose = (next: NoticeChoice): void => {
    wanted.value = next
    stopped.value = false
    if (next === 'off') passedOn(true)
    apply()
  }
  /** There was no answer for too long: off, and it says why. */
  const lapse = (): void => {
    if (wanted.value === 'off') return
    choose('off')
    stopped.value = true
  }
  /** What our server did with the last alert. */
  const passedOn = (taken: boolean): void => {
    clearTimeout(fullTimer)
    full.value = !taken
    if (!taken) fullTimer = setTimeout(() => { full.value = false }, FULL_FOR_MS)
  }

  /** Somebody here has just shown that they open: no more waiting. */
  const again = (): void => {
    retry.audio = { count: 0, at: 0 }
    retry.video = { count: 0, at: 0 }
    look()
  }

  /** By hand, on this device, and for every phone. Needs no internet: what is on goes off at once. */
  const turnHere = (on: boolean): void => {
    offHere.value = !on
    save()
    apply()
    if (on) again()
  }
  // Until storage answers: what was saved, or the last tap made meanwhile, which a reload must find.
  let storing: ReturnType<typeof setInterval> | null = null
  const stored = (): void => {
    if (storing) clearInterval(storing)
    storing = null
  }
  const save = (): void => {
    const saved = saveOffHere(offHere.value === true)
    offForgotten.value = !saved && offHere.value === true
    if (saved) stored()
    else storing ??= setInterval(storeAgain, READ_AGAIN_MS)
  }
  const storeAgain = (): void => {
    if (offHere.value !== null) return save()
    offHere.value = readOffHere()
    if (offHere.value === null) return
    stored()
    apply()
  }
  if (offHere.value === null) storing = setInterval(storeAgain, READ_AGAIN_MS)
  // Another tab of this device: the nursery may be running in either.
  const elsewhere = ({ key }: StorageEvent): void => {
    if (key !== OFF_HERE_STORAGE_KEY) return
    const there = readOffHere()
    if (there === null) return
    // Newer than a tap here that couldn't be saved.
    stored()
    offForgotten.value = false
    offHere.value = there
    apply()
  }
  window.addEventListener('storage', elsewhere)
  onScopeDispose(() => {
    stored()
    clearTimeout(fullTimer)
    window.removeEventListener('storage', elsewhere)
  }, true)

  /** What is on, and whether it works: nothing is claimed before it is known. */
  const here = computed<NoticesHere>(() => {
    const waits = (['audio', 'video'] as const).every(kind => !wants(kind) || (held[kind] && !on[kind]))
    // Trouble stays until it is over; without any, nothing is known yet.
    const unknown = (kind: CaptureKind): false | null => trouble[kind] || (held[kind] && !on[kind] && !waits) ? false : null
    const asks = (kind: CaptureKind): boolean => held[kind] && !on[kind] && (!waits || trouble[kind])
    return {
      choice: choice.value,
      offHere: wanted.value !== 'off' && (offHere.value ?? 'unread'),
      hears: (on.audio ? given.hears : null) ?? unknown('audio'),
      sees: (on.video ? given.sees : null) ?? unknown('video'),
      microphone: on.audio,
      camera: on.video,
      waits,
      stopped: stopped.value && offHere.value === false,
      full: full.value,
      needsTap: asks('audio') ? 'microphone' : asks('video') ? 'camera' : null
    }
  })

  /** For phones. Off here is said also while none wants anything, so that they know before they choose. */
  const report = computed<NoticesReport>(() => {
    if (offHere.value !== false) return 'off'
    const { waits, hears, sees } = here.value
    if (stopped.value) return 'stopped'
    return choice.value !== 'off' && waits ? 'waits' : full.value && hears ? 'full' : { hears, sees }
  })

  return {
    choice,
    report,
    /** For the button here: null while there is nothing to turn off, 'unread' while storage doesn't say whether it is. */
    switchHere: computed(() => offHere.value ? 'off' as const : wanted.value === 'off' ? null : offHere.value === null ? 'unread' as const : 'on' as const),
    offForgotten: readonly(offForgotten),
    turnHere,
    here,
    choose,
    lapse,
    passedOn,
    /** Something that mayRun() goes by has changed. */
    look,
    again,
    relearn: (): void => own?.relearn(),
    /** The camera was changed: no movement is told from the change itself. */
    lookAfresh: (): void => own?.lookAfresh(),
    backOnline: (): void => own?.backOnline()
  }
}

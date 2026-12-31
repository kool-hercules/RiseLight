import { computed, reactive, readonly, ref } from 'vue'
import type { CaptureKind, Copy } from '../utils/nurseryCapture'
import type { Notice } from '../utils/roomNotice/noticeLimits'
import type { NoticeChoice, NoticesHere } from '../utils/roomNotice/noticeSign'
import { createRoomNotice, type NoticeState, type RoomNotice } from '../utils/roomNotice/roomNotice'

/** How often it looks whether something it needs can be opened, while it needs it. */
const LOOK_EVERY_MS = 5_000
const FIRST_RETRY_MS = 15_000
const LONGEST_RETRY_MS = 10 * 60_000
/** One that stops sooner than this didn't really work: tried less and less often, like one that won't open. */
const WORKED_MS = 60_000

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
  borrow: (kind: CaptureKind, gone: () => void) => Promise<Copy>
  watched: () => boolean
  tell: (notice: Notice) => void
}) => {
  const choice = ref<NoticeChoice>('off')
  const given = reactive<NoticeState>({ hears: null, sees: null })
  const on = reactive({ audio: false, video: false })
  const failed = reactive({ audio: false, video: false })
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
    own?.use(kind, null)
    copies[kind]?.giveBack()
    copies[kind] = undefined
    on[kind] = false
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
      const copy = await options.borrow(kind, () => {
        ended = true
        giveBack(kind)
        if (performance.now() - from < WORKED_MS) postpone(kind)
        else retry[kind] = { count: 0, at: 0 }
      })
      if (ended || !mayHave(kind)) return copy.giveBack()
      copies[kind] = copy
      own?.use(kind, copy.track)
      on[kind] = true
      failed[kind] = false
    } catch {
      giveBack(kind)
      if (!mayHave(kind)) return
      failed[kind] = true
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

  const choose = (next: NoticeChoice): void => {
    choice.value = next
    for (const kind of ['audio', 'video'] as const) if (!wants(kind)) failed[kind] = held[kind] = false
    if (next === 'off') {
      if (timer) clearInterval(timer)
      timer = null
      look()
      own?.stop()
      own = null
      return
    }
    own ??= createRoomNotice({ watched: options.watched, tell: options.tell, onState: state => { Object.assign(given, state) } })
    timer ??= setInterval(look, LOOK_EVERY_MS)
    look()
  }

  /** What is on, and whether it works: nothing is claimed before it is known. */
  const here = computed<NoticesHere>(() => {
    const waits = (['audio', 'video'] as const).every(kind => !wants(kind) || (held[kind] && !on[kind]))
    const missing = (kind: CaptureKind): false | null => failed[kind] || (held[kind] && !waits) ? false : null
    return {
      choice: choice.value,
      hears: on.audio ? given.hears : missing('audio'),
      sees: on.video ? given.sees : missing('video'),
      microphone: on.audio,
      camera: on.video,
      waits
    }
  })

  return {
    choice: readonly(choice),
    here,
    choose,
    /** Something that mayRun() goes by has changed. */
    look,
    /** Somebody here has just shown that they open: no more waiting. */
    again: (): void => {
      retry.audio = { count: 0, at: 0 }
      retry.video = { count: 0, at: 0 }
      look()
    },
    relearn: (): void => own?.relearn()
  }
}

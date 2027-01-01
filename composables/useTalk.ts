import { computed, onBeforeUnmount, readonly, ref, watch } from 'vue'
import { isBusy, TALK_LIMIT_MS, type TalkRefusal } from '../utils/talk/talkMessages'
import { startTalkCall } from '../utils/talk/talkCall'
import type { TalkLine } from '../utils/talk/talkLine'
import { microphoneTrouble, openPhoneMicrophone } from '../utils/talk/phoneMicrophone'
import { createTalkRoom } from '../utils/talk/talkRoom'
import type { useMonitorViewer } from './useMonitorViewer'

/** Without the iPad's word for this long, the room doesn't hear the parent. It comes every second. */
const HEARD_LASTS_MS = 2_500
/** Before the first word: setting it up takes a moment, longer through LiveKit. */
const START_MS = { direct: 2_500, livekit: 6_000 }
/** Never heard: the microphone goes off, held or not. */
const GIVE_UP_MS = 12_000
const LOOK_MS = 250
const NOTE_MS = 6_000
/** The iPad ends the longest talk. This is for one that doesn't get to say so. */
const LIMIT_MS = TALK_LIMIT_MS + 3_000
/** It calls itself busy a moment longer than this parent talked, and lets them go on at once. */
const OWN_TALK_ENDS_MS = 3_000
const UNHEARD = 'They can’t hear you'
const BUSY = 'Someone else is talking'
/** After the longest talk, until the room has been heard for a while. */
const PAUSE = 'Wait a moment to talk again'

/** 'opening': the microphone may be on, and nobody has said yet that it is heard. */
export type TalkPhase = 'off' | 'opening' | 'heard' | 'unheard'

/** One at a time on this phone, however many rooms are on screen. */
let talking: object | null = null

/**
 * Hold to talk, for one room. The microphone is on only between press() and
 * whatever ends it first: letting go, leaving the page, a lost connection, a minute.
 */
export const useTalk = (viewer: Pick<ReturnType<typeof useMonitorViewer>, 'credential' | 'nurseryId' | 'talkLine' | 'hush'>) => {
  const self = {}
  const phase = ref<TalkPhase>('off')
  /** The microphone is on, as far as this page knows. */
  const microphoneOn = ref(false)
  const note = ref<string | null>(null)
  /** This room's iPad said that it can be talked to. Kept while the room is on: a lost one is told, not hidden. */
  const offered = ref(false)
  /** Nobody can talk to it now, and why. */
  const not = ref<string | null>(null)
  let spokeAt = -Infinity
  const room = createTalkRoom()
  let stop: (() => void) | null = null
  let noteTimer: ReturnType<typeof setTimeout> | null = null

  const say = (words: string | null): void => {
    if (noteTimer) clearTimeout(noteTimer)
    note.value = words
    noteTimer = words ? setTimeout(() => { note.value = null }, NOTE_MS) : null
  }

  const look = (): void => {
    const iPad = viewer.talkLine()?.iPad() ?? null
    offered.value ||= iPad !== null
    not.value = phase.value !== 'off' ? null : iPad === 'pause' ? PAUSE : isBusy(iPad) && performance.now() - spokeAt > OWN_TALK_ENDS_MS ? BUSY : null
  }

  const press = (): void => {
    if (stop || talking) return
    look()
    if (not.value) return say(not.value)
    const line = viewer.talkLine()
    const credential = viewer.credential.value
    const nurseryId = viewer.nurseryId.value
    if (!line?.iPad() || !credential || !nurseryId) return say(UNHEARD)
    begin(line, () => {
      const iPad = line.nursery?.()
      if (!iPad) throw new Error('The iPad is gone')
      return room.enter(credential, nurseryId, iPad)
    }, nurseryId)
  }

  const begin = (line: TalkLine, enter: () => ReturnType<typeof room.enter>, nurseryId: string): void => {
    talking = self
    say(null)
    phase.value = 'opening'
    let began = performance.now()
    let lastHeard: number | null = null
    // First, so that the room's sound never reaches this microphone.
    viewer.hush(true)
    const microphone = openPhoneMicrophone()
    let open = false
    const finish = (words: string | null = null): void => {
      if (stop !== end) return
      stop = null
      // The microphone before anything else.
      microphone.close()
      microphoneOn.value = false
      clearInterval(timer)
      call.end()
      room.rest()
      viewer.hush(false)
      phase.value = 'off'
      spokeAt = performance.now()
      talking = null
      say(words)
    }
    const end = (): void => finish()
    stop = end
    microphone.track.then(track => {
      if (stop !== end) return
      open = true
      // Not counted: the browser's question whether RiseLight may use it.
      began = performance.now()
      microphoneOn.value = true
      // A call, or the phone's own settings, took it.
      for (const taken of ['ended', 'mute']) track.addEventListener(taken, () => finish(UNHEARD))
    }, cause => {
      const why = microphoneTrouble(cause)
      const words = why === 'refused' ? 'Allow the microphone to talk' : why === 'none' ? 'No microphone here' : UNHEARD
      if (stop === end) finish(words)
      // The parent had to let go to answer that question.
      else if (!stop && why === 'refused') say(words)
    })
    // Joined at once, while the microphone still opens.
    if (line.path === 'livekit') void Promise.resolve().then(enter).catch(() => undefined)
    const call = startTalkCall({
      line,
      microphone: microphone.track,
      publish: async (track, named) => (await enter()).send(track, named),
      heard: heard => {
        if (heard) lastHeard = performance.now()
        phase.value = heard ? 'heard' : lastHeard === null ? phase.value : 'unheard'
      },
      failed: (why: TalkRefusal) => {
        // Without a microphone there is nothing to connect, and that is told already.
        if (stop === end) finish(why === 'busy' ? BUSY : why === 'pause' ? PAUSE : why === 'tap' ? `${UNHEARD}. Touch the iPad once.` : UNHEARD)
      }
    })
    const timer = setInterval(() => {
      const now = performance.now()
      // Another room, another path, or none: the parent holds the button again for it.
      if (viewer.talkLine() !== line || viewer.nurseryId.value !== nurseryId) return finish(UNHEARD)
      if (!open) return
      if (now - began > LIMIT_MS) return finish(PAUSE)
      if (now - (lastHeard ?? began) > (lastHeard === null ? START_MS[line.path] : HEARD_LASTS_MS)) phase.value = 'unheard'
      if (lastHeard === null ? now - began > GIVE_UP_MS : now - lastHeard > GIVE_UP_MS) finish(UNHEARD)
    }, LOOK_MS)
  }

  const release = (): void => stop?.()
  const leavePage = (): void => {
    release()
    room.leave()
  }
  const hidden = (): void => { if (document.visibilityState !== 'visible') leavePage() }
  document.addEventListener('visibilitychange', hidden)
  window.addEventListener('pagehide', leavePage)
  window.addEventListener('blur', release)
  const looks = setInterval(look, 1_000)
  watch(viewer.nurseryId, () => {
    leavePage()
    offered.value = false
    say(null)
  })
  onBeforeUnmount(() => {
    leavePage()
    clearInterval(looks)
    if (noteTimer) clearTimeout(noteTimer)
    document.removeEventListener('visibilitychange', hidden)
    window.removeEventListener('pagehide', leavePage)
    window.removeEventListener('blur', release)
  })

  return {
    offered: readonly(offered),
    phase: readonly(phase),
    microphoneOn: readonly(microphoneOn),
    words: computed(() => ({
      off: note.value ?? not.value ?? 'Hold to talk',
      opening: 'Wait…',
      heard: 'Talking. Let go to stop',
      unheard: UNHEARD
    })[phase.value]),
    press,
    release
  }
}

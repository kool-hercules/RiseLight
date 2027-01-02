import { computed, reactive, ref, watch } from 'vue'
import type { useMonitorViewer as RealViewer, MonitorViewerOptions } from '../../composables/useMonitorViewer'
import type { SoundHold } from '../../utils/soundHold'
import { mutedRooms, setRoomMuted } from '../../utils/mutedRooms'
import { holdListenContext } from '../../utils/listenContext'
import { useMonitorCredential } from '../../composables/useMonitorCredential'
import { createTalkEars, type TalkLine } from '../../utils/talk/talkLine'
import { isBusy, type RoomTalkState } from '../../utils/talk/talkMessages'
import { AMBIENT_SOUNDS } from '../../utils/ambient'
import { createRoomControl } from '../../utils/roomControl/nursery'
import { colorsFor } from '../../utils/roomControl/lightColors'
import { decodeControl, encodeControl, readCameraChange, readLightChange, readSoundChange, type CameraNow, type LightNow, type SoundNow } from '../../utils/roomControl/messages'

// Stands in for composables/useMonitorViewer.ts in e2e/watching.spec.ts, so a
// browser can show the real watching page in every state without a camera, a
// server or a network. Everything after it is the real code: whether sound
// arrives, when it counts as lost, the ring and all that the page says.

/** What a test decides about one room. */
export interface Facts {
  state: string
  error: string | null
  picture: 'moving' | 'frozen' | 'missing' | 'waiting' | 'unchecked' | 'none'
  /** Sound keeps arriving. */
  arriving: boolean
  /** The browser holds the sound back until a tap. */
  blocked: boolean
  /** With `blocked`: something took the sound away after it had played. */
  hold: SoundHold | null
  /** It arrives, and this device plays none of it. */
  silentHere: boolean
  capture: string | null
  gone: boolean
  /** The family watches on the home Wi-Fi alone; with `state` away, why this phone can't get there. */
  homeOnly: boolean
  outOfReach: 'away' | 'full' | null
  /** What its iPad says of being talked to; null: nothing. */
  talk: RoomTalkState | null
  /** The iPad plays the voice that a phone sends it. */
  hearsTalk: boolean
  /** Of what a phone asks about the light: an iPad that answers, one whose page is from before, one that can't check the phone, one that is slow: until this says otherwise. */
  control: 'answers' | 'old' | 'unsure' | 'slow'
  light: LightNow
  /** Null for a page that can change only the light. */
  sound: SoundNow | null
  camera: CameraNow
  /** The other camera gives no picture. */
  cameraFails: boolean
  /** The iPad's browser plays nothing before a tap there. */
  needsTap: boolean
}
const COLORS = { bedtime: '#ffb347', night: '#ffb347', wake: '#ffd166', awake: '#7bd88f' }
const NIGHT: LightNow = { phase: 'night', level: 35, color: COLORS.night, colors: colorsFor('night', COLORS.night, COLORS), next: new Date('2027-01-12T06:30:00').getTime() }

const RAIN: SoundNow = { playing: 'rain', usual: 'rain', volume: 50, sounds: AMBIENT_SOUNDS.map(({ id }) => id), next: { at: new Date('2027-01-12T07:00:00').getTime(), what: 'stops' } }

/** The iPad's own rules, with a made-up light and sound. */
const iPadOf = (id: string) => {
  const control = createRoomControl({
    access: { may: async () => room(id).control === 'unsure' ? null : true, forget: () => undefined },
    on: () => true,
    parts: { light: {
      now: () => ({ ...room(id).light }),
      change: async set => {
        const { light } = room(id)
        const next = readLightChange(set)
        if (!next) return 'value'
        if (next.on === false) Object.assign(light, { phase: 'inactive', level: null, color: null, colors: [] })
        else if (next.on) Object.assign(light, { ...NIGHT })
        else if (light.phase === 'inactive') return 'not-now'
        else Object.assign(light, next)
        return null
      }
    }, camera: {
      now: () => ({ ...room(id).camera }),
      change: async (set: unknown) => {
        const next = readCameraChange(set)
        if (!next) return 'value' as const
        if (room(id).cameraFails) return 'failed' as const
        room(id).camera.facing = next.facing
        return null
      }
    }, ...(room(id).sound && { sound: {
      now: () => ({ ...room(id).sound! }),
      change: async (set: unknown) => {
        const { sound, needsTap } = room(id)
        const next = readSoundChange(set)
        if (!next) return 'value' as const
        if (next.volume !== undefined) sound!.volume = next.volume
        else if (next.play && needsTap) return 'tap' as const
        else Object.assign(sound!, { playing: next.play, next: next.play ? RAIN.next : { at: new Date('2027-01-12T19:00:00').getTime(), what: 'starts' } })
        return null
      }
    } }) }
  })
  watch(() => [room(id).light, room(id).sound, room(id).camera], control.changed, { deep: true })
  return control
}
const iPads: Record<string, ReturnType<typeof iPadOf>> = {}

const names: Record<string, string> = {}
const rooms = reactive<Record<string, Facts>>({})
export const room = (id: string): Facts => {
  // As the test wants it from the first moment, also after a reload.
  rooms[id] ??= { state: 'connected', error: null, picture: 'moving', arriving: true, blocked: false, hold: null, silentHere: false, capture: null, gone: false, homeOnly: false, outOfReach: null, talk: null, hearsTalk: true, control: 'answers', light: { ...NIGHT }, sound: { ...RAIN }, needsTap: false, camera: { facing: 'user', can: true }, cameraFails: false, ...(window as unknown as { facts?: Record<string, Partial<Facts>> }).facts?.[id] }
  return rooms[id]!
}

const cot = (upright: boolean): MediaStream => {
  const canvas = document.createElement('canvas')
  ;[canvas.width, canvas.height] = upright ? [720, 1280] : [1280, 720]
  const draw = canvas.getContext('2d')!
  const paint = (): void => {
    draw.fillStyle = '#3b4252'
    draw.fillRect(0, 0, canvas.width, canvas.height)
    draw.translate(canvas.width / 2, canvas.height / 2)
    draw.fillStyle = '#d8dee9'
    draw.beginPath(); draw.ellipse(-60, 60, 190, 60, 0, 0, 7); draw.fill()
    draw.fillStyle = '#eceff4'
    draw.beginPath(); draw.arc(150, 40, 55, 0, 7); draw.fill()
    draw.fillStyle = '#8f9bb3'
    for (let x = -330; x <= 330; x += 66) draw.fillRect(x - 6, -130, 12, 300)
    draw.fillRect(-340, -140, 680, 14); draw.fillRect(-340, 160, 680, 14)
    draw.setTransform(1, 0, 0, 1, 0, 0)
  }
  paint()
  const stream = canvas.captureStream()
  // Only until every browser has a frame to show. A test runs minutes of its clock
  // at once, and painting through them takes a slow computer longer than the test may.
  let left = 10
  const again = setInterval(() => { paint(); if (!--left) clearInterval(again) }, 200)
  return stream
}

export const useMonitorViewer = ({ nursery }: MonitorViewerOptions = {}): ReturnType<typeof RealViewer> => {
  const credentials = useMonitorCredential()
  const list = (window as unknown as { family: { id: string; displayName: string }[] }).family
  for (const { id, displayName } of list) names[id] = displayName
  const id = ref(nursery?.id ?? list[0]!.id)
  const facts = computed(() => room(id.value))
  const on = ref(false)
  const muted = ref(false)
  const state = computed(() => on.value ? facts.value.state : 'disabled')
  const seen = computed(() => (state.value === 'connected' || (on.value && location.search.includes('keeps'))) && facts.value.picture !== 'none')
  // As the real one does for its first track: until a tap, the browser doesn't let it play.
  if (facts.value.blocked) holdListenContext({}, () => undefined)
  let bytes = 0
  const ears = createTalkEars()
  const hushed = ref(false)
  let heardBy: ReturnType<typeof setInterval> | undefined
  // The real button and microphone code, with an iPad that answers as told.
  const talkLine: TalkLine = {
    path: 'direct',
    iPad: () => facts.value.talk,
    listen: ears.listen,
    say: message => {
      clearInterval(heardBy)
      if (message.type === 'talk-offer') heardBy = setInterval(() => ears.tell({ type: 'talk-heard', id: message.id, heard: facts.value.hearsTalk }), 500)
      return true
    }
  }
  let controlSays = (_message: unknown): void => undefined
  const viewer = {
    tellRoom: (message: Parameters<ReturnType<typeof RealViewer>['tellRoom']>[0]) => {
      if (state.value !== 'connected') return false
      const asked = id.value
      // As it is on the way: bytes, and never at once.
      const say = (answer: Parameters<typeof encodeControl>[0]): void => { const sent = encodeControl(answer); setTimeout(() => { if (id.value === asked) controlSays(decodeControl(sent)) }, 20) }
      if (facts.value.control === 'old') return true
      const ask = (): void => (iPads[asked] ??= iPadOf(asked)).heard({ id: 'phone', device: 'phone', say: answer => { say(answer); return true } }, decodeControl(encodeControl(message)))
      if (facts.value.control !== 'slow') setTimeout(ask, 20)
      else {
        const stop = watch(() => room(asked).control, now => {
          if (now === 'slow') return
          stop()
          ask()
        })
      }
      return true
    },
    listenToRoom: (heard: typeof controlSays) => { controlSays = heard },
    credential: credentials.credential, credentialReady: credentials.ready, loadCredential: credentials.load, saveCredential: credentials.save,
    state, muted,
    error: computed(() => facts.value.error),
    nurseryId: id,
    nurseryName: computed(() => names[id.value] ?? null),
    severalNurseries: ref(list.length > 1),
    nurseryUnavailable: computed(() => facts.value.gone),
    nurseryRemoved: computed(() => facts.value.gone),
    nurseryCapture: computed(() => facts.value.capture),
    videoAvailable: seen,
    picture: computed(() => seen.value ? facts.value.picture : 'none'),
    soundAvailable: computed(() => state.value === 'connected' && facts.value.picture !== 'none'),
    audioBlocked: computed(() => facts.value.blocked),
    soundHold: computed(() => facts.value.hold),
    homeStreaming: ref(false), homeOnly: computed(() => facts.value.homeOnly), outOfReach: computed(() => facts.value.outOfReach),
    tryAgain: () => Object.assign(facts.value, { state: 'connected', outOfReach: null, arriving: true, picture: 'moving' }),
    nativeAudio: false, nativeStatus: ref(null), nativeError: ref(null), nativeAudioStopped: ref(false), nativeCantStart: ref(false), backgroundSound: ref(true), setBackgroundSound: () => undefined,
    accessRemovedMessage: 'This device no longer has access to the monitor',
    connect: async () => { on.value = true },
    disconnect: () => { on.value = false },
    leave: async () => { on.value = false },
    switchNursery: async (next: { id: string }) => { id.value = next.id; muted.value = mutedRooms.has(next.id); on.value = true },
    setMuted: (value: boolean) => { muted.value = value; setRoomMuted(id.value, value) },
    talkLine: () => state.value === 'connected' ? talkLine : null, hush: (on: boolean) => { hushed.value = on },
    talks: computed(() => state.value !== 'connected' ? null : hushed.value ? 'you' : isBusy(facts.value.talk) ? 'someone' : null),
    setAudioElement: () => undefined,
    setVideoElement: (element: HTMLVideoElement | null) => {
      if (!element || element.srcObject) return
      element.srcObject = cot(location.search.includes('upright'))
      void element.play().catch(() => undefined)
    },
    resumePicture: () => undefined,
    retryPicture: () => { facts.value.picture = 'moving' },
    enableAudio: async () => { facts.value.blocked = false },
    // As loud as somebody talking, now more, now less; exact zeros while nothing arrives.
    soundLevel: async () => muted.value || facts.value.blocked ? null : facts.value.arriving ? .004 + .02 * Math.abs(Math.sin(Date.now() / 300)) : 0,
    soundReceived: async () => ({ bytes: facts.value.arriving ? bytes += 100 : bytes, peak: 0.1, speaker: { plays: !facts.value.silentHere, silent: facts.value.silentHere }, ...((hushed.value || isBusy(facts.value.talk)) && { covered: facts.value.talk === 'busy' ? 'unknown' as const : 'alive' as const }) })
  }
  return viewer as unknown as ReturnType<typeof RealViewer>
}
Object.assign(window, { room })

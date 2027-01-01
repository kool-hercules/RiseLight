import { AMBIENT_SOUNDS, createAmbientPlayer, type AmbientAudioContext } from '../../utils/ambient'
import { createLoudRule, soundMoment } from '../../utils/roomNotice/loudRule'
import { splitSound, createRoomNotice, type NoticeState } from '../../utils/roomNotice/roomNotice'

// The nursery's own listening and looking, with a made-up room; see roomNotice.spec.ts.

const heard: { notices: string[]; states: NoticeState[]; speakers: number } = { notices: [], states: [], speakers: 0 }
const connect = AudioNode.prototype.connect
AudioNode.prototype.connect = function (this: AudioNode, ...to: unknown[]) {
  if (to[0] instanceof AudioDestinationNode) heard.speakers++
  return (connect as (...to: unknown[]) => AudioNode).apply(this, to)
} as AudioNode['connect']

const room = { crying: false, moving: false, dark: false, frozen: false, watched: false }
let stop = (): void => undefined

const start = async (): Promise<void> => {
  const context = new AudioContext()
  await context.resume()
  const microphone = context.createMediaStreamDestination()
  const hiss = context.createBufferSource()
  hiss.buffer = context.createBuffer(1, context.sampleRate * 2, context.sampleRate)
  hiss.buffer.getChannelData(0).forEach((_, at, data) => { data[at] = (Math.random() * 2 - 1) * 0.001 })
  hiss.loop = true
  hiss.connect(microphone)
  hiss.start()
  const voice = context.createOscillator()
  voice.type = 'sawtooth'
  voice.frequency.value = 450
  const mouth = context.createGain()
  mouth.gain.value = 0
  voice.connect(mouth).connect(microphone)
  voice.start()
  setInterval(() => { mouth.gain.value = room.crying && context.currentTime % 1 < 0.7 ? 0.1 : 0 }, 50)

  const canvas = document.createElement('canvas')
  Object.assign(canvas, { width: 640, height: 360 })
  const draw = canvas.getContext('2d')!
  const tiles = Array.from({ length: 16 * 9 * 4 }, () => 60 + Math.random() * 120)
  let at = 0
  setInterval(() => {
    if (room.frozen) return
    tiles.forEach((grey, tile) => {
      draw.fillStyle = room.dark ? '#000' : `rgb(${grey},${grey},${grey})`
      draw.fillRect(tile % 32 * 20, Math.floor(tile / 32) * 20, 20, 20)
    })
    if (room.dark) return
    if (room.moving) at++
    draw.fillStyle = '#fff'
    for (let stripe = 0; stripe < 6; stripe++) draw.fillRect(200 + 25 * Math.sin(at / 5) + stripe * 20, 180, 10, 90)
  }, 66)
  const camera = canvas.captureStream(15)
  const notice = createRoomNotice({ watched: () => room.watched, ownVoice: () => false, tell: async word => { heard.notices.push(word); return 'told' }, onState: state => heard.states.push(state) })
  notice.use('audio', microphone.stream.getAudioTracks()[0])
  notice.use('video', camera.getVideoTracks()[0])
  stop = notice.stop
}

/** Two minutes of a sound this iPad plays itself, as its microphone hears it: at which seconds the room counts as loud. */
const playItself = async (id: (typeof AMBIENT_SOUNDS)[number]['id'], gain: number): Promise<number[]> => {
  const context = new OfflineAudioContext(2, 48_000 * 120, 48_000)
  const ear = context.createGain()
  ear.gain.value = gain
  // The player waits for a context that runs. This one does once it is rendered.
  const played = new Proxy(context, {
    get: (own, key) => {
      if (key === 'state') return 'running'
      if (key === 'destination') return ear
      if (key === 'resume' || key === 'close') return async () => undefined
      const value = Reflect.get(own, key, own) as unknown
      return typeof value === 'function' ? value.bind(own) : value
    }
  })
  const player = createAmbientPlayer({ factory: () => played as unknown as AmbientAudioContext })
  player.setVolume(1)
  if (!await player.play(id)) throw new Error(`${id} did not play`)
  const both = context.createChannelMerger(2)
  const { forLevel, forPitch } = splitSound(context, ear)
  forLevel.connect(both, 0, 0)
  forPitch.connect(both, 0, 1)
  both.connect(context.destination)
  const rendered = await context.startRendering()
  const [level, pitch] = [rendered.getChannelData(0), rendered.getChannelData(1)]
  if (level.every(sample => sample === 0)) throw new Error(`${id} was silent`)
  const rule = createLoudRule()
  const loud: number[] = []
  for (let tenth = 0; tenth < 1_200; tenth++) {
    rule.hear([soundMoment(level.subarray(tenth * 4_800, (tenth + 1) * 4_800), pitch.subarray(tenth * 4_800, (tenth + 1) * 4_800), 48_000)])
    if (tenth % 10 === 9 && rule.sound()) loud.push(Math.floor(tenth / 10))
  }
  return loud
}

Object.assign(window, { heard, room, start, stop: () => stop(), playItself, sounds: AMBIENT_SOUNDS.map(sound => sound.id) })

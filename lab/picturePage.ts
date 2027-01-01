import { createDirectNursery } from '../utils/direct/nursery'
import { createDirectLink } from '../utils/direct/phone'
import type { NurseryMessage, PhoneMessage } from '../utils/direct/messages'
import { createNurseryCapture, USUAL_SHAPE } from '../utils/nurseryCapture'

// One end of a direct stream, with the real code of both ends; see picture.mjs.

const base64url = (bytes: ArrayBuffer): string => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const
const identityOf = async (kind: 'nursery' | 'member', keys: { privateKey: JsonWebKey; publicKey: string }) => {
  const certificate = await RTCPeerConnection.generateCertificate(ALGORITHM)
  const fingerprint = certificate.getFingerprints()[0]!.value!.toUpperCase()
  const key = await crypto.subtle.importKey('jwk', keys.privateKey, ALGORITHM, false, ['sign'])
  const at = Date.now()
  const payload = base64url(new TextEncoder().encode(JSON.stringify({ aud: 'stream', kind, nursery: 'maya', device: kind, fingerprint, at, exp: at + 3_600_000 })).buffer as ArrayBuffer)
  const signature = base64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(payload)))
  const identity = { certificate, fingerprint, grant: `${payload}.${signature}`, publicKey: keys.publicKey, now: () => Date.now() }
  return async () => identity
}

const own = window as unknown as {
  relay: (message: unknown) => void; hear: (message: unknown) => void
  peers: RTCPeerConnection[]; video: HTMLVideoElement; keys: () => Promise<unknown>
  startNursery: typeof startNursery; startPhone: typeof startPhone; measure: typeof measure
}
own.peers = []
const Peer = window.RTCPeerConnection
window.RTCPeerConnection = class extends Peer { constructor(...given: ConstructorParameters<typeof Peer>) { super(...given); own.peers.push(this) } }
own.keys = async () => {
  const pair = await crypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify'])
  return { privateKey: await crypto.subtle.exportKey('jwk', pair.privateKey), publicKey: base64url(await crypto.subtle.exportKey('raw', pair.publicKey)) }
}
const listeners: ((message: any, from: string) => void)[] = []
own.hear = message => { for (const listener of listeners) listener(message, 'member') }
const signal = { send: (message: unknown) => { own.relay(message); return true }, listen: (heard: (message: any, from: string) => void) => { listeners.push(heard); return () => undefined } }

const startNursery = async (keys: Parameters<typeof identityOf>[1], sharper: boolean): Promise<void> => {
  // This browser has no H.264, and an iPad encodes that with a chip: call what it has by that name.
  const { getParameters, setParameters } = RTCRtpSender.prototype
  const real = new WeakMap<object, RTCRtpCodecParameters[]>()
  RTCRtpSender.prototype.getParameters = function () {
    const parameters = getParameters.call(this)
    if (this.track?.kind === 'video') {
      const codecs = parameters.codecs.map(codec => ({ ...codec, mimeType: 'video/H264' }))
      real.set(codecs, parameters.codecs)
      parameters.codecs = codecs
    }
    return parameters
  }
  RTCRtpSender.prototype.setParameters = function (parameters) {
    return setParameters.call(this, { ...parameters, codecs: real.get(parameters.codecs) ?? parameters.codecs })
  }
  const identity = await identityOf('nursery', keys)
  const capture = createNurseryCapture({
    mayReopen: async () => true,
    open: async kind => {
      const { width, height, frameRate } = USUAL_SHAPE
      const stream = await navigator.mediaDevices.getUserMedia(kind === 'video'
        ? { video: { width, height, frameRate } }
        : { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 } })
      const [mediaStreamTrack] = stream.getTracks()
      return { mediaStreamTrack, stop: () => mediaStreamTrack!.stop() } as never
    }
  })
  createDirectNursery({
    nurseryId: 'maya', signal: signal as { send: (message: NurseryMessage) => boolean; listen: typeof signal.listen }, identity,
    wanted: () => true, openMedia: capture.borrow, mayAskAgain: async () => true, allowed: async () => ['member'], onPhones: () => undefined, sharper: () => sharper
  })
}
const startPhone = async (keys: Parameters<typeof identityOf>[1], detail: boolean): Promise<void> => {
  const stream = new MediaStream()
  own.video = Object.assign(document.createElement('video'), { muted: true, autoplay: true, srcObject: stream })
  document.body.append(own.video)
  createDirectLink({
    nurseryId: 'maya', signal: signal as { send: (message: PhoneMessage) => boolean; listen: typeof signal.listen }, identity: await identityOf('member', keys),
    pictureWanted: () => true, detailWanted: () => detail, track: track => { stream.addTrack(track); void own.video.play() }, ended: why => console.log('ended', why)
  })
}
/** The totals so far, of whichever end this is. */
const measure = async () => {
  const all = [...(await own.peers.at(-1)!.getStats()).values()] as Record<string, any>[]
  const of = (type: string, kind: string) => all.find(stat => stat.type === type && stat.kind === kind) ?? {}
  const pair = all.find(stat => stat.type === 'candidate-pair' && stat.nominated) ?? {}
  return { at: performance.now(), sound: of('inbound-rtp', 'audio'), picture: of('inbound-rtp', 'video'), sent: of('outbound-rtp', 'video'), available: pair.availableOutgoingBitrate, roundTrip: pair.currentRoundTripTime }
}
Object.assign(own, { startNursery, startPhone, measure })

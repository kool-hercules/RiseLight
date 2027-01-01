import { vi } from 'vitest'

// A phone's connection as the iPad sees it, which always works.

export const print = (first: string) => `${first}${':0A'.repeat(31)}`
export const describeAs = (fingerprint: string, kinds = ['audio', 'video']) => `v=0\r\na=fingerprint:sha-256 ${fingerprint}\r\n${kinds.map(kind => `m=${kind} 9 x\r\n`).join('')}a=candidate:1 1 udp 1 192.168.1.20 5000 typ host\r\n`

export class FakePeer extends EventTarget {
  static all: FakePeer[] = []
  iceGatheringState = 'complete'
  connectionState = 'new'
  localDescription = { sdp: describeAs(print('AA')) }
  onconnectionstatechange: (() => void) | null = null
  ondatachannel: ((event: { channel: FakeChannel }) => void) | null = null
  remote: string | null = null
  channel = new FakeChannel()
  transceivers = (['audio', 'video'] as const).map(kind => ({
    receiver: { track: { kind } }, direction: 'recvonly',
    sender: { track: null as unknown, replaceTrack: vi.fn(async function (this: { track: unknown }, track: unknown) { this.track = track }), getParameters: () => ({ encodings: [{}] }), setParameters: vi.fn(async (_: unknown) => undefined) }
  }))
  constructor() { super(); FakePeer.all.push(this) }
  getTransceivers() { return this.transceivers }
  async setRemoteDescription({ sdp }: { sdp: string }) {
    this.remote = sdp
    this.transceivers = this.transceivers.filter(({ receiver }) => sdp.includes(`m=${receiver.track.kind} `))
  }
  async setLocalDescription() {}
  stats = new Map<string, Record<string, unknown>>()
  async getStats() { return this.stats }
  close() { this.connectionState = 'closed' }
  connect() {
    this.connectionState = 'connected'
    this.onconnectionstatechange?.()
    this.ondatachannel?.({ channel: this.channel })
  }
}
export class FakeChannel {
  label = 'link'
  readyState = 'open'
  sent: unknown[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  send(data: string) { this.sent.push(JSON.parse(data)) }
  hear(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }) }
}

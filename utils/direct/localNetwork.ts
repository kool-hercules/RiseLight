// Keeps the direct path inside the home. No STUN or TURN server is ever used,
// but that is not enough: with IPv6 a device's own address may be reachable
// from the whole internet. So neither side offers, nor accepts, any address
// except a private one. A phone that reaches home through the family's own VPN
// has a private address and counts as being there.

const PRIVATE_V4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.)\d/
/** fc00::/7 (unique local) and fe80::/10 (link local). */
const PRIVATE_V6 = /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i
/** A browser's stand-in for its address, which only the same network can look up. */
const MDNS = /^[0-9a-z-]+\.local$/i

export const isHomeAddress = (address: string): boolean =>
  PRIVATE_V4.test(address) || PRIVATE_V6.test(address) || MDNS.test(address)

const isHomeCandidate = (line: string): boolean => {
  // candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ...
  const [, , , , address = '', , , type] = line.split(' ')
  return type === 'host' && isHomeAddress(address)
}

/** The description with only home addresses left in it, and no others mentioned. */
export const onlyHomeAddresses = (sdp: string): string => sdp
  .split('\r\n')
  .filter(line => !line.startsWith('a=candidate:') || isHomeCandidate(line))
  .map(line => line.startsWith('c=IN ') ? 'c=IN IP4 0.0.0.0' : line.startsWith('a=rtcp:') ? 'a=rtcp:9 IN IP4 0.0.0.0' : line)
  .join('\r\n')

export const hasAddress = (sdp: string): boolean => sdp.includes('\r\na=candidate:')

const network64 = (address: string): string | null => {
  if (!address.includes(':')) return null
  const [head, tail] = address.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const all = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  return all.slice(0, 4).map(part => part.replace(/^0+(?=.)/, '')).join(':')
}

/**
 * Whether the route in use stays at home, as far as the browser says. Two
 * public IPv6 addresses do if they are on the same network: a `.local` name can
 * stand for one. Browsers may hide an address; what was offered is checked above.
 */
export const staysHome = (local: string | undefined, remote: string | undefined): boolean => {
  if (!remote || isHomeAddress(remote)) return true
  const network = network64(remote)
  return Boolean(network && local && network64(local) === network)
}

/** The addresses of the route in use; empty while there is none. */
export const routeOf = async (peer: RTCPeerConnection): Promise<{ local?: string; remote?: string; relayed?: boolean }> => {
  const stats = await peer.getStats()
  const all = [...stats.values()] as Record<string, unknown>[]
  const transport = all.find(stat => stat.type === 'transport' && stat.selectedCandidatePairId)
  const pair = (transport && stats.get(transport.selectedCandidatePairId as string)) ??
    all.find(stat => stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded')
  if (!pair) return {}
  const [local, remote] = [stats.get(pair.localCandidateId), stats.get(pair.remoteCandidateId)]
  return { local: local?.address, remote: remote?.address, relayed: [local, remote].some(end => end?.candidateType === 'relay') }
}

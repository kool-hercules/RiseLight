const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export const randomSecret = (bytes = 32): string => {
  const value = new Uint8Array(bytes)
  crypto.getRandomValues(value)
  return bytesToBase64Url(value)
}

export const parsePairingPayload = (payload: string): string | null => {
  const trimmed = payload.trim()
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'riselight:' || url.hostname !== 'pair') return null
    const invite = url.searchParams.get('invite')
    return invite && /^[A-Za-z0-9_-]{40,64}$/.test(invite) ? invite : null
  } catch {
    return /^[A-Za-z0-9_-]{40,64}$/.test(trimmed) ? trimmed : null
  }
}

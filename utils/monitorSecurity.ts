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

const INVITE = /^[A-Za-z0-9_-]{40,64}$/

const parsePayload = (payload: string, parameter: 'invite' | 'claim'): string | null => {
  const trimmed = payload.trim()
  try {
    const url = new URL(trimmed)
    const isLink = (url.protocol === 'https:' || url.protocol === 'http:') && url.pathname.replace(/\/+$/, '') === '/monitor'
    const isApp = url.protocol === 'riselight:' && url.hostname === 'pair'
    if (!isLink && !isApp) return null
    const invite = url.searchParams.get(parameter)
    return invite && INVITE.test(invite) ? invite : null
  } catch {
    return INVITE.test(trimmed) ? trimmed : null
  }
}

/**
 * Accepts an invitation link (https://<site>/monitor/?invite=...), the older
 * riselight://pair?invite=... form, or the bare code.
 */
export const parsePairingPayload = (payload: string): string | null => parsePayload(payload, 'invite')

/** The code a nursery device shows to join a family: https://<site>/monitor/?claim=..., or the bare code. */
export const parseNurseryClaim = (payload: string): string | null => parsePayload(payload, 'claim')

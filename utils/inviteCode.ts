// The short code that stands in for an invitation link when it has to be read
// out loud: RL-7K2M9-QXDPA. Ten Crockford base32 characters (50 bits), no I,
// L, O or U. Shared by the API (issuing and looking up) and the join screen.

export const INVITE_CODE_LENGTH = 10
export const INVITE_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const CODE = new RegExp(`^[${INVITE_CODE_ALPHABET}]{${INVITE_CODE_LENGTH}}$`)

/** Reads a typed code however it was typed; null when it can't be one. */
export const normalizeInviteCode = (value: string): string | null => {
  let compact = value.toUpperCase().replace(/[\s\-–—_.]/g, '')
  if (compact.length === INVITE_CODE_LENGTH + 2 && compact.startsWith('RL')) compact = compact.slice(2)
  // Crockford: letters that look like digits read as those digits.
  compact = compact.replace(/O/g, '0').replace(/[IL]/g, '1')
  return CODE.test(compact) ? compact : null
}

export const formatInviteCode = (code: string): string => `RL-${code.slice(0, 5)}-${code.slice(5)}`

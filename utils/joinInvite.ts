import { ref } from 'vue'
import { normalizeInviteCode } from './inviteCode'

// Invitations sent from a parent's phone: https://<site>/join/#i=<token>, or
// the short code read out loud. (The nursery's own QR code is a /monitor/
// link; see parsePairingPayload in monitorSecurity.ts.)

export interface JoinInvite {
  /** Exactly one of these. */
  token?: string
  code?: string
  /** The link says this is for adding your own phone. Wording only. */
  forOwnPhone?: boolean
}

const TOKEN = /^[A-Za-z0-9_-]{40,64}$/

/** The invitation in a join link's fragment, e.g. "#i=...&t=device". */
export const joinInviteFromHash = (hash: string): JoinInvite | null => {
  const fields = new URLSearchParams(hash.replace(/^#/, ''))
  const token = fields.get('i')
  if (!token || !TOKEN.test(token)) return null
  return { token, forOwnPhone: fields.get('t') === 'device' }
}

/** Reads a pasted or scanned join link, or a typed code. */
export const parseJoinPayload = (payload: string): JoinInvite | null => {
  const trimmed = payload.trim()
  // Pasting the whole shared message works too.
  const link = /https?:\/\/\S+/i.exec(trimmed)?.[0]
  if (link) {
    try {
      const url = new URL(link)
      return url.pathname.replace(/\/+$/, '') === '/join' ? joinInviteFromHash(url.hash) : null
    } catch {
      return null
    }
  }
  const code = normalizeInviteCode(trimmed)
  return code ? { code } : null
}

// An invitation on its way to the join screen from elsewhere in the app (a
// universal link, the scanner). In memory only: it must not reach a URL,
// history or storage.
const offered = ref<JoinInvite | null>(null)
export const offeredJoinInvite = offered
export const offerJoinInvite = (invite: JoinInvite): void => { offered.value = invite }
export const takeOfferedJoinInvite = (): JoinInvite | null => {
  const invite = offered.value
  offered.value = null
  return invite
}

/**
 * Set when a link was opened on a device that is already in a family, which stays
 * where it is. 'checking': whether it still is. 'unchecked': there was no answer.
 */
export const joinLinkNotice = ref<boolean | 'checking' | 'unchecked'>(false)

/** Set when an iPad's code was opened on a phone that still waits to be let into a family: the waiting screen says it wasn't used. */
export const ipadCodeUnused = ref(false)

/** Set to open the scanner for an iPad's code on the monitor page, from wherever that is offered. */
export const addNurseryWanted = ref(false)
/** The room it was opened for, because its iPad is off. It is only listed first: the parent still says which room it is. */
export const roomToReconnect = ref<string | null>(null)
export const reconnectIPad = (room: string): void => {
  roomToReconnect.value = room
  addNurseryWanted.value = true
}

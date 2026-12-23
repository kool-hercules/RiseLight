import type { PairingRequest } from '../types/monitor'

/**
 * Whether a request came from the code on the nursery's own screen, which is
 * what the slot is for. Someone invited from a parent's phone may wait for
 * hours, and must not take the slot (or the code on it) meanwhile. Servers
 * before remote invites send no purpose and know only the in-person kind.
 */
export const isInPersonRequest = (request: Pick<PairingRequest, 'purpose'>): boolean =>
  (request.purpose ?? 'nursery_pairing') === 'nursery_pairing'

// What the pairing slot shows. Every view renders inside the same fixed-size
// box, so moving between them (a code appears, a parent scans it, a request is
// approved) never moves anything else on the screen.
export type PairingSlotView = 'idle' | 'creating' | 'qr' | 'expired' | 'request' | 'done'

export interface PairingSlotInput {
  /** A decision was just made: hold its confirmation briefly. */
  justDecided: boolean
  pendingCount: number
  /** A QR code is on hand and its countdown hasn't run out. */
  qrLive: boolean
  inviteExpired: boolean
  /** "Invite family" was tapped and the code isn't back yet. */
  creating: boolean
}

// A waiting request outranks a live code: someone is standing there holding
// their phone, and the code is spent once they've used it anyway.
export const pairingSlotView = (input: PairingSlotInput): PairingSlotView => {
  if (input.justDecided) return 'done'
  if (input.pendingCount > 0) return 'request'
  if (input.creating) return 'creating'
  if (input.qrLive) return 'qr'
  if (input.inviteExpired) return 'expired'
  return 'idle'
}

/** How long the "added" or "turned down" confirmation stays before the slot resets. */
export const DECISION_CONFIRMATION_MS = 2500

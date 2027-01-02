import { randomBytes } from 'node:crypto'
import { INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH } from '../../../utils/inviteCode'
import type { InvitePurpose, PairingRequest } from '../../../types/monitor'
import { query } from './db'
import { can, type Actor, type MemberRole } from './permissions'
import { ME, letInFrom } from './newDevices'
import { consumeRateLimit, credentialHash, credentialHashes } from './server'

/** How long a member invite may live, and what the app offers. */
export const MEMBER_INVITE_LIFETIMES_SECONDS: readonly number[] = [3600, 86_400, 604_800]
export const DEFAULT_MEMBER_INVITE_SECONDS = 86_400
/** Adding your own phone: both phones are in your hands. */
export const DEVICE_INVITE_SECONDS = 15 * 60
/** How long a request from a member invite waits for an admin, at least. */
export const MEMBER_REQUEST_LIFETIME_SECONDS = 86_400

/** Codes an approver may try on one request before it is turned down. */
export const APPROVAL_CODE_TRIES = 5
// Longer than any request can wait, so the tries never start over.
export const APPROVAL_CODE_WINDOW_SECONDS = 8 * 86_400

/** Counts a try at a request's six-digit code. Which try it was; more than APPROVAL_CODE_TRIES is one too many. */
export const countApprovalTry = async (requestId: string): Promise<number> => {
  const key = `approve-code:${requestId}`
  const allowed = await consumeRateLimit(key, APPROVAL_CODE_TRIES, APPROVAL_CODE_WINDOW_SECONDS)
  if (!allowed) return APPROVAL_CODE_TRIES + 1
  const [row] = await query<{ hits: number }>('select hits from api_rate_limits where key = $1', [key])
  return row?.hits ?? APPROVAL_CODE_TRIES
}

/** Ten random base32 characters. 256 is a multiple of 32, so no bias. */
export const newInviteCode = (): string =>
  Array.from(randomBytes(INVITE_CODE_LENGTH), byte => INVITE_CODE_ALPHABET[byte % 32]).join('')

/** Prefixed so a code's hash can never equal a link token's or a device secret's. */
const codeText = (code: string): string => `invite-code:${code}`
export const inviteCodeHash = (code: string): string => credentialHash(codeText(code))
export const inviteCodeHashes = (code: string): string[] => credentialHashes(codeText(code))

/**
 * SQL: the invite's creator may still grant what it grants. Checked when an
 * invite is redeemed; decide_join_request checks it again at approval. Member
 * and device invites always have a creator; a pairing code made on the nursery
 * device has none. `i` is the pairing_invites row.
 */
export const INVITER_STILL_ALLOWED = `(
  (i.created_by_member_id is null and i.purpose = 'nursery_pairing')
  or exists (
    select 1 from members c
     where c.id = i.created_by_member_id and c.household_id = i.household_id and c.removed_at is null
       and (c.access_expires_at is null or c.access_expires_at > now())
       and (
         (i.purpose = 'nursery_pairing' and c.access_role in ('owner', 'admin'))
         or (i.purpose = 'member' and family_can_grant(c.access_role, i.grant_role))
         or (i.purpose = 'device' and exists (
           select 1 from members t
            where t.id = i.target_member_id and t.removed_at is null
              and ((t.id = c.id and c.access_role <> 'sitter') or family_role_manages(c.access_role, t.access_role))
         ))
       )
  )
)`

interface PendingRow {
  id: string
  display_name: string
  fingerprint: string
  status: PairingRequest['status']
  created_at: string
  purpose: InvitePurpose
  label: string | null
  grant_role: MemberRole | null
  grant_access_expires_at: string | null
  target_member_id: string | null
  target_role: MemberRole | null
  target_name: string | null
  invited_by: string | null
  nursery_names: string[] | null
  let_in_from: string | null
}

const mayDecide = (actor: Actor, row: PendingRow): boolean => {
  if (actor.kind === 'nursery') return row.purpose !== 'nursery_claim'
  switch (row.purpose) {
    case 'nursery_pairing':
      return can(actor, 'request.decide')
    case 'member':
      return row.grant_role !== null && can(actor, 'member.invite', { role: row.grant_role })
    case 'device':
      if (!row.target_member_id || !row.target_role) return false
      return row.target_member_id === actor.memberId
        ? can(actor, 'invite.own_device')
        : can(actor, 'device.revoke', { memberId: row.target_member_id, role: row.target_role })
    default:
      return false
  }
}

// Everything waiting except a nursery asking to be claimed, which has a flow of its own.
const waitingRows = (deviceId: string, requestId: string | null): Promise<PendingRow[]> => query<PendingRow>(
  `with ${ME()} select r.id, r.display_name, r.fingerprint, r.status::text as status, r.created_at,
          r.purpose::text as purpose, i.label, i.grant_role::text as grant_role, i.grant_access_expires_at,
          i.target_member_id, t.access_role::text as target_role, t.display_name as target_name, c.display_name as invited_by,
          case when cardinality(i.grant_nursery_ids) > 0 then array(
            select n.display_name from monitors n
             where n.id = any(i.grant_nursery_ids) and n.household_id = r.household_id and n.removed_at is null
             order by n.sort_order, n.created_at
          ) end as nursery_names, ${letInFrom('r', 'i')} as let_in_from
     from me
     join pairing_requests r on r.household_id = me.household_id
     join pairing_invites i on i.id = r.invite_id
     left join members c on c.id = i.created_by_member_id
     left join members t on t.id = i.target_member_id and t.removed_at is null
    where ($2::uuid is null or r.id = $2)
      and r.status = 'pending' and r.expires_at > now() and r.purpose <> 'nursery_claim'
    order by r.created_at`,
  [deviceId, requestId]
)

/** For a remote request, the code its approver must type. Null for the in-person kind, and for anything not waiting. */
export const requiredCode = async (deviceId: string, actor: Actor, requestId: string): Promise<{ code: string; canDecide: boolean } | null> => {
  const [row] = await waitingRows(deviceId, requestId)
  return row && row.purpose !== 'nursery_pairing' ? { code: row.fingerprint, canDecide: mayDecide(actor, row) } : null
}

/**
 * Join requests still waiting in this family, with what an approver needs to
 * judge them. The caller filters by `canDecide` when its actor may not see the
 * rest. Mirrors who decide_join_request lets decide; that function is the
 * authority.
 */
export const waitingRequests = async ({ id }: { id: string }, actor: Actor): Promise<PairingRequest[]> => {
  const rows = await waitingRows(id, null)
  return rows.map(row => ({
    id: row.id,
    displayName: row.display_name,
    // Only the in-person code is compared by eye. A remote one must come from
    // the person joining, so an approver is never sent it.
    ...(row.purpose === 'nursery_pairing' ? { fingerprint: row.fingerprint } : {}),
    status: row.status,
    createdAt: row.created_at,
    purpose: row.purpose,
    role: row.purpose === 'device' ? row.target_role : row.grant_role,
    memberName: row.target_name,
    label: row.label,
    // The in-person code belongs to the nursery, not to a person.
    invitedBy: row.purpose === 'nursery_pairing' ? null : row.invited_by,
    accessExpiresAt: row.grant_access_expires_at,
    nurseryNames: row.nursery_names,
    ...(row.let_in_from && { approvableFrom: row.let_in_from }),
    canDecide: mayDecide(actor, row)
  }))
}

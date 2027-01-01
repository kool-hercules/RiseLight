import { endpoint, HttpError, json, only, readJson, routeId } from './_lib/http'
import { query } from './_lib/db'
import { familyChanges } from './_lib/familyMark'
import { authenticate, credentialHash, databaseRule, enforceRateLimit, isUuid, opaqueSecret, type AuthContext, type MemberRecord } from './_lib/server'
import { can, canGrant, type MemberRole } from './_lib/permissions'
import {
  DEFAULT_MEMBER_INVITE_SECONDS,
  DEVICE_INVITE_SECONDS,
  inviteCodeHash,
  MEMBER_INVITE_LIFETIMES_SECONDS,
  newInviteCode,
  waitingRequests
} from './_lib/invites'
import { formatInviteCode } from '../../utils/inviteCode'
import type { CreatedFamilyInvite, FamilyInvite, FamilyInvitesResponse, FamilyInviteStatus, InviteRole } from '../../types/monitor'

// Invites sent from a parent's phone: "join our family" for another adult, and
// "add a phone" for yourself. The in-person QR code the nursery shows stays in
// pairing-invites.ts. Every invite here only lets someone ask; an admin (or
// you, for your own phone) approves in pairing-requests.ts.

const INVITE_ROLES: readonly InviteRole[] = ['admin', 'caregiver', 'sitter']
const MAXIMUM_SITTER_SECONDS = 366 * 86_400
// Ended invites stay on the list this long, so "it expired" is visible.
const HISTORY_DAYS = 7

const requireMember = ({ member }: AuthContext): MemberRecord => {
  if (!member) throw new HttpError(403, 'Send invitations from a parent device')
  return member
}

const list = async (auth: AuthContext): Promise<FamilyInvitesResponse> => {
  const member = requireMember(auth)
  const { device, actor } = auth
  const invitableRoles = INVITE_ROLES.filter(role => canGrant(member.access_role, role))
  const managesInvites = invitableRoles.length > 0

  const rows = await query<{
    id: string
    purpose: 'member' | 'device'
    grant_role: MemberRole | null
    label: string | null
    created_by_member_id: string | null
    invited_by: string | null
    created_at: string
    expires_at: string
    grant_access_expires_at: string | null
    status: FamilyInviteStatus
  }>(
    // People you invite are the whole admin team's business; the phones you
    // add for yourself are only yours.
    `select i.id, i.purpose::text as purpose, i.grant_role::text as grant_role, i.label, i.created_by_member_id,
            m.display_name as invited_by, i.created_at, i.expires_at, i.grant_access_expires_at,
            case
              when r.status = 'approved' then 'joined'
              when i.revoked_at is not null then 'cancelled'
              when r.status = 'rejected' then 'declined'
              when r.id is not null and r.expires_at > now() then 'requested'
              when r.id is not null or i.consumed_at is not null or i.expires_at <= now() then 'expired'
              else 'active'
            end as status
       from pairing_invites i
       left join pairing_requests r on r.invite_id = i.id
       left join members m on m.id = i.created_by_member_id
      where i.household_id = $1
        and ((i.purpose = 'member' and $3) or (i.purpose = 'device' and i.target_member_id = $2))
        and greatest(i.expires_at, i.created_at, r.expires_at) > now() - make_interval(days => $4)
      order by i.created_at desc
      limit 50`,
    [device.household_id, member.id, managesInvites, HISTORY_DAYS]
  )
  const invites: FamilyInvite[] = rows.map(row => ({
    id: row.id,
    kind: row.purpose,
    role: row.purpose === 'device' ? member.access_role : row.grant_role,
    label: row.label,
    invitedBy: row.invited_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    accessExpiresAt: row.grant_access_expires_at,
    status: row.status,
    canCancel: (row.status === 'active' || row.status === 'requested')
      && (row.purpose === 'device' || (row.grant_role !== null && can(actor, 'member.invite', { role: row.grant_role })))
  }))

  const nurseries = managesInvites
    ? await query<{ id: string; display_name: string }>(
      'select id, display_name from monitors where household_id = $1 and removed_at is null order by sort_order, created_at',
      [device.household_id]
    )
    : []

  // Owners and admins see everyone waiting, including someone only the owner
  // can approve; anyone else sees only their own new phone.
  const pending = (await waitingRequests(device.household_id, actor)).filter(item => managesInvites || item.canDecide)

  return {
    role: member.access_role,
    accessExpiresAt: member.access_expires_at,
    invitableRoles,
    canAddOwnDevice: can(actor, 'invite.own_device'),
    nurseries: nurseries.map(item => ({ id: item.id, displayName: item.display_name })),
    invites,
    pending
  }
}

interface Grant {
  kind: 'member' | 'device'
  role: InviteRole | null
  label: string | null
  nurseryIds: string[] | null
  accessExpiresAt: string | null
  expiresInSeconds: number
}

const parseGrant = (body: unknown): Grant => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invitation details required')
  const input = body as Record<string, unknown>
  if (input.kind === 'device') {
    return { kind: 'device', role: null, label: null, nurseryIds: null, accessExpiresAt: null, expiresInSeconds: DEVICE_INVITE_SECONDS }
  }
  if (input.kind !== 'member') throw new HttpError(400, "kind must be 'member' or 'device'")
  const role = INVITE_ROLES.find(item => item === input.role)
  if (!role) throw new HttpError(400, 'Choose admin, caregiver or babysitter')

  let label: string | null = null
  if (input.label !== undefined && input.label !== null) {
    if (typeof input.label !== 'string') throw new HttpError(400, 'The name must be text')
    label = input.label.trim().replace(/\s+/g, ' ') || null
    if (label && label.length > 40) throw new HttpError(400, 'The name must be 40 characters or fewer')
  }

  const expiresInSeconds = input.expiresInSeconds ?? DEFAULT_MEMBER_INVITE_SECONDS
  if (typeof expiresInSeconds !== 'number' || !MEMBER_INVITE_LIFETIMES_SECONDS.includes(expiresInSeconds)) {
    throw new HttpError(400, 'Invitations last 1 hour, 24 hours or 7 days')
  }

  let nurseryIds: string[] | null = null
  if (input.nurseryIds !== undefined && input.nurseryIds !== null) {
    if (!Array.isArray(input.nurseryIds) || input.nurseryIds.length > 50 || !input.nurseryIds.every(isUuid)) {
      throw new HttpError(400, 'Unknown nursery')
    }
    nurseryIds = input.nurseryIds.length ? [...new Set(input.nurseryIds.map(id => id.toLowerCase()))] : null
  }
  if (nurseryIds && role === 'admin') throw new HttpError(400, 'Admins see every nursery')

  let accessExpiresAt: string | null = null
  if (role === 'sitter') {
    const until = typeof input.accessExpiresAt === 'string' ? Date.parse(input.accessExpiresAt) : Number.NaN
    if (Number.isNaN(until)) throw new HttpError(400, 'Choose when the babysitter’s access ends')
    if (until <= Date.now()) throw new HttpError(400, 'The babysitter’s access must end in the future')
    if (until > Date.now() + MAXIMUM_SITTER_SECONDS * 1000) throw new HttpError(400, 'A babysitter’s access can last up to a year')
    accessExpiresAt = new Date(until).toISOString()
  } else if (input.accessExpiresAt !== undefined && input.accessExpiresAt !== null) {
    throw new HttpError(400, 'Only a babysitter’s access can end by itself')
  }

  return { kind: 'member', role, label, nurseryIds, accessExpiresAt, expiresInSeconds }
}

const create = async (request: Request, auth: AuthContext): Promise<CreatedFamilyInvite> => {
  const member = requireMember(auth)
  const { device, actor } = auth
  // Refuse people who can't invite anyone before reading what they sent.
  if (!can(actor, 'invite.own_device')) throw new HttpError(403, 'You can’t send invitations')
  const grant = parseGrant(await readJson(request))
  if (grant.role && !can(actor, 'member.invite', { role: grant.role })) {
    throw new HttpError(403, grant.role === 'admin' ? 'Only the owner can invite an admin' : 'Only the owner and admins can invite people')
  }
  if (grant.kind === 'device') await enforceRateLimit(`invite:device:${member.id}`, 20, 3600)
  else await enforceRateLimit(`invite:create:${member.id}`, 20, 86_400)

  const token = opaqueSecret()
  const code = newInviteCode()
  // One statement: the creator's right to grant this is checked again against
  // the current row, a sitter's invite can't outlive their access, and every
  // chosen nursery must be a live one in this family. lock_family_actor looks
  // under the family's lock, so a device that is being removed at this very
  // moment either makes it before, and it is cancelled with it, or not at all.
  const [created] = await query<{ id: string; expires_at: string }>(
    `with inviter as (
       select a.member_id as id from lock_family_actor($2) a
        where a.member_id = $3 and a.household_id = $1
          and case when $6 = 'member' then family_can_grant(a.access_role, $7::member_role) else a.access_role <> 'sitter' end
          and (select count(*) from monitors n where n.id = any($9::uuid[]) and n.household_id = $1 and n.removed_at is null)
              = coalesce(cardinality($9::uuid[]), 0)
     ), created as (
       insert into pairing_invites (
         household_id, created_by_device_id, created_by_member_id, invite_hash, short_code_hash, purpose,
         grant_role, label, grant_nursery_ids, grant_access_expires_at, target_member_id, expires_at
       )
       select $1, $2, inviter.id, $4, $5, $6::invite_purpose, $7::member_role, $8, $9::uuid[], $10::timestamptz,
              case when $6 = 'device' then inviter.id end,
              least(now() + make_interval(secs => $11::int), $10::timestamptz)
         from inviter
       returning id, expires_at
     ), logged as (
       insert into family_events (household_id, actor_member_id, actor_device_id, kind, detail)
       select $1, $3, $2, 'invite_created', jsonb_build_object('inviteId', created.id, 'purpose', $6::text, 'accessRole', $7::text, 'label', $8::text)
         from created
     )
     select id, expires_at from created`,
    [device.household_id, device.id, member.id, credentialHash(token), inviteCodeHash(code), grant.kind,
      grant.role, grant.label, grant.nurseryIds, grant.accessExpiresAt, grant.expiresInSeconds]
  ).catch(error => databaseRule(error, { 'not authorized': new HttpError(403, 'You can’t send that invitation') }))
  if (!created) {
    if (grant.nurseryIds) throw new HttpError(400, 'Unknown nursery')
    throw new HttpError(403, 'You can’t send that invitation')
  }

  // In the fragment, which browsers never send: the token stays out of access
  // logs, Referer headers and link previews. `t=device` only picks the join
  // screen's wording.
  const link = new URL('/join/', new URL(request.url).origin)
  link.hash = `i=${token}${grant.kind === 'device' ? '&t=device' : ''}`
  return { id: created.id, kind: grant.kind, link: link.toString(), code: formatInviteCode(code), expiresAt: created.expires_at }
}

const cancel = async (inviteId: string | null, auth: AuthContext): Promise<void> => {
  const member = requireMember(auth)
  const { device, actor } = auth
  if (!isUuid(inviteId)) throw new HttpError(400, 'Invitation ID required')
  const [invite] = await query<{ purpose: string; grant_role: MemberRole | null; target_member_id: string | null }>(
    `select purpose::text as purpose, grant_role::text as grant_role, target_member_id from pairing_invites
      where id = $1 and household_id = $2 and purpose in ('member', 'device')`,
    [inviteId, device.household_id]
  )
  const allowed = invite && (invite.purpose === 'device'
    ? invite.target_member_id === member.id
    : invite.grant_role !== null && can(actor, 'member.invite', { role: invite.grant_role }))
  // Whether it exists is only told to people who can see the list.
  if (!invite || (!allowed && (invite.purpose === 'device' || !can(actor, 'request.decide')))) {
    throw new HttpError(404, 'Invitation not found')
  }
  if (!allowed) throw new HttpError(403, 'Only the owner can cancel an admin invitation')

  // The household lock comes first, as in decide_join_request, so cancelling
  // and approving take turns: the loser finds the request no longer pending.
  // (NO KEY UPDATE, so it doesn't block a redeem's foreign-key check.) A redeem
  // that lands between this statement's snapshot and its locks leaves nothing
  // to update, so the second try sees, and rejects, the request it created.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [cancelled] = await query<{ id: string }>(
      `with family as materialized (
         select id from households where id = $2 for no key update
       ), rejected as (
         update pairing_requests set status = 'rejected', decided_by_device_id = $3, decided_at = now()
          where household_id = (select id from family) and invite_id = $1 and status = 'pending'
         returning invite_id
       ), cancelled as (
         update pairing_invites i set revoked_at = now()
          where i.household_id = (select id from family) and i.id = $1 and i.revoked_at is null
            and ((i.consumed_at is null and i.expires_at > now()) or exists (select 1 from rejected))
         returning i.id, i.label
       ), logged as (
         insert into family_events (household_id, actor_member_id, actor_device_id, kind, detail)
         select $2, $4, $3, 'invite_cancelled', jsonb_build_object('inviteId', cancelled.id, 'label', cancelled.label)
           from cancelled
       )
       select id from cancelled`,
      [inviteId, device.household_id, device.id, member.id]
    )
    if (cancelled) return
  }
  throw new HttpError(409, 'That invitation has already been used or has ended')
}

export default endpoint(async (request, context) => {
  only(request, ['GET', 'POST', 'DELETE'])
  const auth = await authenticate(request)
  if (request.method === 'GET') return json(await list(auth))
  if (request.method === 'POST') return json(await create(request, auth), 201)
  await familyChanges(auth.device.household_id, context)
  await cancel(routeId(request, 'family-invites'), auth)
  return json({ cancelled: true })
})

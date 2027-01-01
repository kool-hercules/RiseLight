import { endpoint, json, only, readJson, clientIp } from './_lib/http'
import { query } from './_lib/db'
import { consumeRateLimit, credentialHash, enforceRateLimit, fingerprint, isSecret, PAIRING_REQUEST_LIFETIME_SECONDS, validName } from './_lib/server'
import { isFull } from './_lib/homeFamilies'
import { inviteCodeHash, INVITER_STILL_ALLOWED, MEMBER_REQUEST_LIFETIME_SECONDS } from './_lib/invites'
import { normalizeInviteCode } from '../../utils/inviteCode'
import type { InviteProblem, InvitePurpose } from '../../types/monitor'

// Older clients show `error` as it is; the join screen goes by `reason`.
const PROBLEMS: Record<InviteProblem, string> = {
  expired: 'This invitation has expired. Ask for a new one.',
  used: 'This invitation was already used. Ask for a new one.',
  cancelled: 'This invitation was cancelled. Ask for a new one.',
  unavailable: 'This invitation no longer works. Ask for a new one.',
  unknown: 'Invitation is expired or already used'
}

const FULL = 'RiseLight can’t take new families right now, so this phone can’t be linked yet. The night light works as always. Please try again in a few days.'
const USE_THE_LINK = 'Codes can’t be used right now. Open the invitation link instead, or ask for its QR code.'

interface JoinRequestRow {
  id: string
  fingerprint: string
  purpose: InvitePurpose
  expires_at: string
  inviter: string | null
}

// What the person who asked is told. The inviter's name is the only thing
// about the family anyone learns before being approved, and only once the
// invite is spent on their request.
const accepted = (row: JoinRequestRow): Response => json({
  requestId: row.id,
  fingerprint: row.fingerprint,
  status: 'pending',
  ...(row.purpose === 'nursery_pairing' ? {} : { kind: row.purpose, inviterName: row.inviter, expiresAt: row.expires_at })
}, 202)

export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const ip = clientIp(request, context)
  await enforceRateLimit(`redeem:${ip}`, 12)
  const body = await readJson<{ invite?: unknown; code?: unknown; deviceName?: unknown; deviceSecret?: unknown }>(request)

  // A link token, or the short code read out loud. Codes are short enough to
  // be worth guessing at, so guesses are limited much harder: per address, and
  // across all addresses.
  let column: 'invite_hash' | 'short_code_hash'
  let given: string
  let givenHash: string
  if (body.code !== undefined) {
    const code = typeof body.code === 'string' && body.code.length <= 40 ? normalizeInviteCode(body.code) : null
    if (!code) return json({ error: 'That is not an invitation code' }, 400)
    await enforceRateLimit(`redeem:code:${ip}`, 5, 900)
    // Somebody guessing from many networks can use this up for everyone, so
    // point to the way in that it doesn't cover.
    if (!await consumeRateLimit('redeem:global', 300)) {
      return json({ error: USE_THE_LINK, reason: 'use_link' }, 429)
    }
    column = 'short_code_hash'
    given = code
    givenHash = inviteCodeHash(code)
  } else {
    if (!isSecret(body.invite)) return json({ error: 'Invalid invitation' }, 400)
    column = 'invite_hash'
    given = body.invite
    givenHash = credentialHash(body.invite)
  }
  if (!isSecret(body.deviceSecret)) return json({ error: 'Invalid device credential' }, 400)
  const displayName = validName(body.deviceName)
  const deviceSecretHash = credentialHash(body.deviceSecret)

  // Before the invitation is spent. Without a `reason`, every version of the app shows the words as they are.
  if (await isFull(column, givenHash)) return json({ error: FULL }, 403)

  const requestId = crypto.randomUUID()

  // Consuming the invite and creating the request is one statement: two
  // devices racing on the same invitation get exactly one request between
  // them. An invite for a deleted family, one with no live nursery to home the
  // request on, or one whose creator can no longer grant it, can't be used.
  //
  // An in-person request lives 30 minutes. One from a member invite lives a
  // day, or until the invite would have expired if that is later, but never
  // past the sitter's access window it would open.
  //
  // The household is locked before the invite (the lock the insert's foreign
  // key takes anyway), so this can't deadlock with removing the inviter.
  const [created] = await query<JoinRequestRow>(
    `with family as materialized (
       select h.id from households h
        where h.id = (select household_id from pairing_invites where ${column} = $1) and h.deleted_at is null
          for key share
     ), invite as (
       update pairing_invites i set consumed_at = now()
        where i.household_id = (select id from family) and i.${column} = $1 and i.consumed_at is null and i.revoked_at is null and i.expires_at > now()
          and i.purpose <> 'nursery_claim'
          and (i.grant_access_expires_at is null or i.grant_access_expires_at > now())
          and ${INVITER_STILL_ALLOWED}
          and exists (
            select 1 from monitors n
             where n.household_id = i.household_id and n.removed_at is null
               and (i.monitor_id is null or n.id = i.monitor_id)
               and (coalesce(cardinality(i.grant_nursery_ids), 0) = 0 or n.id = any(i.grant_nursery_ids))
          )
        returning i.id, i.household_id, i.monitor_id, i.purpose, i.expires_at, i.grant_access_expires_at, i.created_by_member_id
     ), request as (
       insert into pairing_requests (
         id, invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint,
         purpose, device_kind, expires_at
       )
       select $2, invite.id, invite.household_id,
              coalesce(invite.monitor_id, (
                select n.id from monitors n
                 where n.household_id = invite.household_id and n.removed_at is null
                 order by n.sort_order, n.created_at limit 1
              )),
              $3, $4, $5, invite.purpose, 'member',
              least(
                greatest(
                  now() + make_interval(secs => case when invite.purpose = 'member' then $7::int else $6::int end),
                  invite.expires_at
                ),
                invite.grant_access_expires_at
              )
         from invite
       returning id, fingerprint, purpose, expires_at
     )
     select request.id, request.fingerprint, request.purpose::text as purpose, request.expires_at, m.display_name as inviter
       from request cross join invite left join members m on m.id = invite.created_by_member_id`,
    [givenHash, requestId, displayName, deviceSecretHash, fingerprint(given, requestId),
      PAIRING_REQUEST_LIFETIME_SECONDS, MEMBER_REQUEST_LIFETIME_SECONDS]
  )
  if (created) return accepted(created)

  // Not usable: say why, to someone who holds the token or code. If it was
  // this same device that used it (the first answer got lost on a bad
  // connection), hand its request back instead.
  const [known] = await query<JoinRequestRow & { mine: boolean; used: boolean; cancelled: boolean; expired: boolean }>(
    `select r.id, r.fingerprint, i.purpose::text as purpose, r.expires_at, m.display_name as inviter,
            coalesce(r.requested_credential_hash = $2 and r.status = 'pending' and r.expires_at > now(), false) as mine,
            i.consumed_at is not null as used, i.revoked_at is not null as cancelled, i.expires_at <= now() as expired
       from pairing_invites i
       left join pairing_requests r on r.invite_id = i.id
       left join members m on m.id = i.created_by_member_id
      where i.${column} = $1`,
    [givenHash, deviceSecretHash]
  )
  if (known?.mine) return accepted(known)
  const reason: InviteProblem = !known
    ? 'unknown'
    : known.cancelled ? 'cancelled' : known.used ? 'used' : known.expired ? 'expired' : 'unavailable'
  return json({ error: PROBLEMS[reason], reason }, 410)
})

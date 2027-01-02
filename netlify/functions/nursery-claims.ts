import type { Context } from '@netlify/functions'
import { endpoint, HttpError, json, only, readJson, routeId, clientIp } from './_lib/http'
import { query, type Statement } from './_lib/db'
import { familyChanges } from './_lib/familyMark'
import { accessChanged } from './_lib/connection'
import { closeRooms } from './_lib/rooms'
import { checkWait, claimWait, nurseryWait, unlessWaiting } from './_lib/newDevices'
import {
  authenticate, credentialHash, credentialHashes, databaseRule, enforceRateLimit, fingerprint, isSecret, isUuid,
  opaqueSecret, PAIRING_REQUEST_LIFETIME_SECONDS, validName, type AuthContext
} from './_lib/server'
import {
  CLAIM_HAS_NURSERIES, CLAIM_HAS_PHONES, CLAIM_HAS_PHONES_THERE, NURSERY_NAME_TAKEN, NURSERY_NOT_FOUND,
  type NurseryClaimDecision, type NurseryClaimResume, type NurseryClaimState, type NurseryClaimStatus
} from '../../types/monitor'

// A nursery device that started its own family joins an existing one. The new
// nursery shows a code, an owner's or admin's phone scans it and names the
// room, someone standing at the nursery approves, and the phone confirms. Only
// the confirmation moves anything (claim_nursery in 0004): a nursery device can
// pair phones and remove people, so its own approval must never be enough.
//
// Nursery device:
//   POST /nursery-claims              makes a five-minute code
//   GET  /nursery-claims              which family it is in, and who is asking
//   POST /nursery-claims/:id          { action } approves, or rejects
// Owner's or admin's phone:
//   POST /nursery-claims/redeem       { claim, displayName } or { claim, replaceNurseryId }
//   GET  /nursery-claims              its unfinished request, if any
//   GET  /nursery-claims/:id          'confirm' once the nursery approved
//   POST /nursery-claims/:id          { action } confirms, or rejects

// Every statement here that writes locks the family's household row first, as
// claim_nursery and the other family functions do, so none can deadlock.

const CLAIM_LIFETIME_SECONDS = 300

/** The device that approved request `r` is still the one in that room. */
const APPROVED = `exists (select 1 from devices d where d.id = r.nursery_approved_by_device_id
                           and d.monitor_id = r.monitor_id and d.revoked_at is null)`

const nurseryOnly = ({ device }: AuthContext): void => {
  if (device.kind !== 'nursery') throw new HttpError(403, 'Only a nursery device can do that')
}

/** Mirrors claim_nursery, so the nursery hears it before showing a code. */
const requireJoinable = async (auth: AuthContext): Promise<void> => {
  const [family] = await query<{ phones: boolean; nurseries: boolean }>(
    `select exists (
              select 1 from devices d join members m on m.id = d.member_id
               where d.household_id = $1 and d.kind = 'member' and d.revoked_at is null and m.removed_at is null
            ) as phones,
            exists (select 1 from monitors n where n.household_id = $1 and n.removed_at is null and n.id <> $2) as nurseries`,
    [auth.device.household_id, auth.device.monitor_id]
  )
  if (family.nurseries) throw new HttpError(409, CLAIM_HAS_NURSERIES)
  if (family.phones) throw new HttpError(409, CLAIM_HAS_PHONES)
}

const createClaim = async (request: Request): Promise<Response> => {
  const auth = await authenticate(request)
  nurseryOnly(auth)
  await requireJoinable(auth)
  await enforceRateLimit(`invite:${auth.device.id}`, 30, 3600)
  const claim = opaqueSecret()
  const expiresAt = new Date(Date.now() + CLAIM_LIFETIME_SECONDS * 1000).toISOString()
  // One live claim at a time: a new code retires the last one, and turns down
  // whoever had already used it.
  const [created] = await query<{ id: string }>(
    `with family as materialized (
       select id from households where id = $1 and deleted_at is null for key share
     ), retired as (
       update pairing_invites set expires_at = now()
        where household_id = (select id from family) and purpose = 'nursery_claim' and consumed_at is null and expires_at > now()
     ), dropped as (
       update pairing_requests set status = 'rejected', decided_by_device_id = $3, decided_at = now()
        where household_id = (select id from family) and purpose = 'nursery_claim' and status = 'pending'
     )
     insert into pairing_invites (household_id, monitor_id, created_by_device_id, invite_hash, expires_at, purpose)
     select id, $2, $3, $4, $5, 'nursery_claim' from family
     returning id`,
    [auth.device.household_id, auth.device.monitor_id, auth.device.id, credentialHash(claim), expiresAt]
  )
  // The phone confirmed at this very moment, and that family is gone.
  if (!created) throw new HttpError(409, 'This nursery has just joined another family')
  const link = new URL('/monitor/', new URL(request.url).origin)
  link.searchParams.set('claim', claim)
  return json({ claim, qrPayload: link.toString(), expiresAt, expiresInSeconds: CLAIM_LIFETIME_SECONDS }, 201)
}

const claimState = async (request: Request): Promise<Response> => {
  const auth = await authenticate(request)
  return auth.device.kind === 'nursery' ? nurseryState(auth) : unfinished(auth)
}

/** Only the phone that scanned can finish a request, so only it is told of one. */
const unfinished = async ({ device }: AuthContext): Promise<Response> => {
  const [pending] = await query<{ id: string; name: string; fingerprint: string; replaces: boolean; approved: boolean }>(
    `select r.id, coalesce(old.display_name, r.display_name) as name, r.fingerprint,
            r.replaces_monitor_id is not null as replaces, ${APPROVED} as approved
       from pairing_requests r
       left join monitors old on old.id = r.replaces_monitor_id
      where r.claimed_by_device_id = $1 and r.purpose = 'nursery_claim' and r.status = 'pending' and r.expires_at > now()
      order by r.created_at desc limit 1`,
    [device.id]
  )
  return json({
    request: pending
      ? {
          id: pending.id, nurseryName: pending.name, fingerprint: pending.fingerprint, replaces: pending.replaces,
          status: pending.approved ? 'confirm' : 'pending'
        }
      : null
  } satisfies NurseryClaimResume)
}

const nurseryState = async (auth: AuthContext): Promise<Response> => {
  const [[nursery], [pending]] = await Promise.all([
    query<{ display_name: string }>('select display_name from monitors where id = $1', [auth.device.monitor_id]),
    query<{ id: string; name: string; fingerprint: string; replaces: boolean; family_name: string; requested_by: string; approved: boolean }>(
      `select r.id, coalesce(old.display_name, r.display_name) as name, r.fingerprint,
              r.replaces_monitor_id is not null as replaces, h.display_name as family_name, d.display_name as requested_by,
              r.nursery_approved_by_device_id is not distinct from $2 as approved
         from pairing_requests r
         join devices d on d.id = r.claimed_by_device_id
         join households h on h.id = d.household_id
         left join monitors old on old.id = r.replaces_monitor_id
        where r.household_id = $1 and r.purpose = 'nursery_claim' and r.status = 'pending' and r.expires_at > now()
        order by r.created_at desc limit 1`,
      [auth.device.household_id, auth.device.id]
    )
  ])
  return json({
    householdId: auth.device.household_id,
    familyName: auth.household.display_name,
    nursery: { id: auth.device.monitor_id, displayName: nursery.display_name },
    pending: pending
      ? {
          id: pending.id, nurseryName: pending.name, fingerprint: pending.fingerprint, replaces: pending.replaces,
          familyName: pending.family_name, requestedBy: pending.requested_by, approvedHere: pending.approved
        }
      : null
  } satisfies NurseryClaimState)
}

const redeem = async (request: Request, ip: string): Promise<Response> => {
  const { device } = await authenticate(request, 'nursery.manage')
  await enforceRateLimit(`claim:${ip}`, 10, 3600)
  const body = await readJson<{ claim?: string; displayName?: string; replaceNurseryId?: string }>(request)
  if (!isSecret(body.claim)) throw new HttpError(400, 'That is not a nursery code')
  const replaces = body.replaceNurseryId ?? null
  if (replaces !== null && !isUuid(replaces)) throw new HttpError(400, 'Nursery ID required')

  // Checked before the code is used up, so a taken name can be corrected and
  // the same code tried again. claim_nursery checks again on approval.
  let displayName: string
  if (replaces) {
    const [old] = await query<{ display_name: string }>(
      'select display_name from monitors where id = $1 and household_id = $2 and removed_at is null', [replaces, device.household_id])
    if (!old) throw new HttpError(404, NURSERY_NOT_FOUND)
    displayName = old.display_name
    // Before anybody walks to the iPad. Checked again when it is confirmed.
    await checkWait(nurseryWait(device.id, replaces))
  } else {
    displayName = validName(body.displayName)
    const [taken] = await query<{ id: string }>(
      'select id from monitors where household_id = $1 and removed_at is null and lower(display_name) = lower($2)',
      [device.household_id, displayName])
    if (taken) throw new HttpError(409, NURSERY_NAME_TAKEN)
  }

  const requestId = crypto.randomUUID()
  const requestFingerprint = fingerprint(body.claim, requestId)
  // requested_credential_hash is for a joining phone's own secret. A nursery
  // keeps the credential it has, so this one matches nothing.
  const [created] = await query<{ id: string }>(
    `with family as materialized (
       select h.id from households h
        where h.id = (select household_id from pairing_invites where invite_hash = any($1::text[])) and h.id <> $7 and h.deleted_at is null
          for key share
     ), invite as (
       update pairing_invites i set consumed_at = now()
        where household_id = (select id from family) and invite_hash = any($1::text[]) and purpose = 'nursery_claim'
          and consumed_at is null and revoked_at is null and expires_at > now()
        returning id, household_id, monitor_id
     )
     insert into pairing_requests (
       id, invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint,
       purpose, device_kind, expires_at, claimed_by_device_id, replaces_monitor_id
     )
     select $2, id, household_id, monitor_id, $3, $4, $5, 'nursery_claim', 'nursery',
            now() + make_interval(secs => $6), $8, $9
       from invite
     returning id`,
    [credentialHashes(body.claim), requestId, displayName, credentialHash(opaqueSecret()), requestFingerprint,
      PAIRING_REQUEST_LIFETIME_SECONDS, device.household_id, device.id, replaces]
  )
  if (!created) {
    // Used up by this very phone, whose answer got lost: that request, which may
    // be for another room than the one named now. Nobody else is told of it.
    const [mine] = await query<{ id: string; fingerprint: string; name: string; replaces: boolean }>(
      `select r.id, r.fingerprint, coalesce(old.display_name, r.display_name) as name, r.replaces_monitor_id is not null as replaces
         from pairing_invites i
         join pairing_requests r on r.invite_id = i.id
         left join monitors old on old.id = r.replaces_monitor_id
        where i.invite_hash = any($1::text[]) and i.purpose = 'nursery_claim' and r.claimed_by_device_id = $2
          and r.status = 'pending' and r.expires_at > now()`,
      [credentialHashes(body.claim), device.id]
    )
    if (mine) return json({ requestId: mine.id, fingerprint: mine.fingerprint, status: 'pending', nurseryName: mine.name, replaces: mine.replaces }, 202)
  }
  if (!created) throw new HttpError(410, 'That nursery code has expired or was already used. Make a new one on the nursery.')
  return json({ requestId, fingerprint: requestFingerprint, status: 'pending' }, 202)
}

const claimStatus = async (request: Request, requestId: string): Promise<Response> => {
  // Not by action: a phone that lost its admin role meanwhile still hears the
  // answer to its own request, and only its own.
  const { device } = await authenticate(request)
  const [claim] = await query<{ status: NurseryClaimStatus['status'] }>(
    `select case when status <> 'pending' then status::text
                 when expires_at <= now() then 'expired'
                 when ${APPROVED} then 'confirm'
                 else 'pending' end as status
       from pairing_requests r where id = $1 and purpose = 'nursery_claim' and claimed_by_device_id = $2`,
    [requestId, device.id]
  )
  if (!claim) throw new HttpError(404, 'Nursery request not found')
  return json({ status: claim.status } satisfies NurseryClaimStatus)
}

/**
 * On the connection service, both nurseries changed hands: the one this device
 * was, in the family it left, and the one it is now.
 */
const endConnections = (requestId: string, householdId: string, context: Context): Promise<boolean> => accessChanged(async () => {
  const [claim] = await query<{ household_id: string; monitor_id: string; replaces_monitor_id: string | null }>(
    'select household_id, monitor_id, replaces_monitor_id from pairing_requests where id = $1', [requestId])
  if (!claim) throw new Error('The request is gone')
  return {
    households: [householdId, claim.household_id],
    nurseries: [claim.monitor_id, claim.replaces_monitor_id].filter(id => id !== null)
  }
}, context)

const decide = async (request: Request, requestId: string, context: Context): Promise<Response> => {
  // claim_nursery checks who may do which: the nursery itself approves, and
  // only the phone that scanned its code confirms.
  const auth = await authenticate(request)
  const { action } = await readJson<{ action?: string }>(request)
  if (action !== 'approve' && action !== 'reject') throw new HttpError(400, 'Approve or reject action required')
  // The family it joins, and the one it leaves, where its own pass is from.
  const [left] = await query<{ household_id: string }>('select household_id from pairing_requests where id = $1', [requestId])
  await Promise.all([...new Set([auth.device.household_id, ...(left ? [left.household_id] : [])])].map(id => familyChanges(id, context)))
  let result: { status: 'confirm' | 'approved' | 'rejected'; householdId?: string; monitorId?: string; nurseryName?: string; previousRooms?: string[] }
  const claim: Statement = ['select claim_nursery($1, $2, $3) as result', [requestId, auth.device.id, action]]
  try {
    [{ result }] = action === 'approve'
      ? await unlessWaiting<{ result: typeof result }>(claimWait(auth.device.id, requestId), claim, { lock: false })
      : await query<{ result: typeof result }>(...claim)
  } catch (error) {
    return databaseRule(error, {
      'not pending': new HttpError(404, 'That request is no longer waiting. Make a new code.'),
      'nursery has not approved': new HttpError(409, 'Approve it on the nursery device first'),
      'nursery family has phones': new HttpError(409, auth.device.kind === 'nursery' ? CLAIM_HAS_PHONES : CLAIM_HAS_PHONES_THERE),
      'nursery family has other nurseries': new HttpError(409, CLAIM_HAS_NURSERIES),
      'claimant no longer has access': new HttpError(410, 'The phone that asked can no longer add a nursery to that family'),
      'nursery name taken': new HttpError(409, `${NURSERY_NAME_TAKEN} in that family. Make a new code and choose another name.`),
      'nursery to replace not found': new HttpError(410, 'The nursery to replace is no longer in that family'),
      'already in this family': new HttpError(409, 'This nursery is already in that family'),
      'not authorized': new HttpError(403, 'This device cannot approve that request')
    })
  }
  if (result.status !== 'approved') return json({ status: result.status } satisfies NurseryClaimDecision)
  // The rooms were renamed, so an old media token only opens an empty one. If
  // closing fails the nursery has still joined, but whoever is in the old room
  // stays there, perhaps watching the replaced device: say so, and
  // expire-sitters.ts keeps trying.
  const closed = await Promise.all([closeRooms(result.previousRooms ?? [], context), endConnections(requestId, result.householdId!, context)])
  return json({
    status: 'approved',
    nursery: { id: result.monitorId!, displayName: result.nurseryName! },
    disconnected: closed.every(Boolean)
  } satisfies NurseryClaimDecision)
}

export default endpoint(async (request, context) => {
  only(request, ['GET', 'POST'])
  const id = routeId(request, 'nursery-claims')
  if (id === null) return request.method === 'POST' ? createClaim(request) : claimState(request)
  if (id === 'redeem' && request.method === 'POST') return redeem(request, clientIp(request, context))
  if (!isUuid(id)) throw new HttpError(400, 'Nursery request ID required')
  return request.method === 'POST' ? decide(request, id, context) : claimStatus(request, id)
})

import { credentialKeys, markIn } from './credentialKeys'
import { query } from './db'
import { KEY_TROUBLE_DAYS, STILL_IN } from './server'

export interface KeyUse {
  /** Devices that can still come in, by the key their link was made with. */
  inUse: number
  other: number
  neither: number
  /** Of those on the other key: not seen for 30 days. */
  otherUnseen: number
  /** Invitations and requests to join that still wait, and bring a device on the other key. */
  otherWaiting: number
}

/** Null while there is only one key: then nobody is asked. */
export const keyUse = async (): Promise<KeyUse | null> => {
  const [inUse, other] = credentialKeys().map(({ mark }) => mark ?? 'first')
  if (!other) return null
  const rows = await query<{ key: string; devices: number; unseen: number; waiting: number }>(
    `select coalesce(key, 'first') as key, sum(device)::int as devices, sum(unseen)::int as unseen, sum(1 - device)::int as waiting
       from (
         select ${markIn('d.credential_hash')} as key, 1 as device,
                (coalesce(d.last_seen_at, d.created_at) <= now() - interval '${KEY_TROUBLE_DAYS} days')::int as unseen
           from devices d where ${STILL_IN}
         union all
         select ${markIn('i.invite_hash')}, 0, 0 from pairing_invites i
          where i.consumed_at is null and i.revoked_at is null and i.expires_at > now()
         union all
         select ${markIn('r.requested_credential_hash')}, 0, 0 from pairing_requests r
          where r.status = 'pending' and r.expires_at > now() and r.purpose <> 'nursery_claim'
       ) made group by 1`
  )
  const of = (key: string) => rows.find(row => row.key === key)
  return {
    inUse: of(inUse)?.devices ?? 0,
    other: of(other)?.devices ?? 0,
    neither: rows.filter(({ key }) => key !== inUse && key !== other).reduce((sum, { devices }) => sum + devices, 0),
    otherUnseen: of(other)?.unseen ?? 0,
    otherWaiting: of(other)?.waiting ?? 0
  }
}

/** For the function log, once a day while there are two keys: counts, and nobody's ID. */
export const logKeyUse = async (): Promise<void> => {
  const use = await keyUse()
  if (!use) return
  console.log(`Credential keys: ${use.inUse} devices on the key in use, ${use.other} on the other (${use.otherUnseen} of them not seen for ` +
    `${KEY_TROUBLE_DAYS} days), ${use.neither} on neither. Open invitations and requests on the other: ${use.otherWaiting}. ` +
    (use.neither ? `A key is missing for ${use.neither}.` : use.other || use.otherWaiting ? 'Keep both keys.' : 'Nothing needs the key that is not in use.'))
}

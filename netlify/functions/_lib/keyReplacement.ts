import { FIRST_KEY, markIn, numberOf, readKeys, type CredentialKey } from './credentialKeys'
import { query } from './db'
import { KEY_TROUBLE_DAYS, STILL_IN } from './server'

interface Use {
  /** What a person can know the key by: its mark, or that it is the first. */
  name: string
  /** Whether what hangs on it can be told from what hangs on a key we don't have. */
  known: boolean
  /** Devices that can still come in, and were linked with this key. */
  devices: number
  /** Of those: not seen for 30 days. */
  unseen: number
  /** Invitations and requests to join that still wait. */
  waiting: number
}

/** How many still hang on each of our keys, in their order, and on none of them. */
const keyUse = async (keys: CredentialKey[]): Promise<{ uses: Use[]; neither: number }> => {
  const rows = await query<{ key: string | null; devices: number; unseen: number; waiting: number; first: number | null }>(
    `select key, sum(device)::int as devices, sum(unseen)::int as unseen, sum(1 - device)::int as waiting, ${FIRST_KEY} as first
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
  // Hashes without a mark don't say whose they are. Devices have told which key it is.
  const proven = rows[0]?.first ?? null
  const first = keys.find(key => !key.mark && (proven === null || numberOf(key) === proven))
  const uses = keys.map(key => {
    const isFirst = key === first
    const row = key.mark || isFirst ? rows.find(item => item.key === key.mark) : undefined
    return {
      name: `${key.mark ? `mark ${key.mark}` : isFirst ? 'the first key' : 'not a key that any device was linked with'}, in ${key.setting}`,
      known: !!key.mark || numberOf(key) === proven,
      devices: row?.devices ?? 0, unseen: row?.unseen ?? 0, waiting: row?.waiting ?? 0
    }
  })
  const sum = (items: { devices: number }[]) => items.reduce((total, { devices }) => total + devices, 0)
  return { uses, neither: sum(rows) - sum(uses) }
}

/** For the function log, once a day while there are two keys or something is odd about them: counts, and nobody's ID. */
export const logKeyUse = async (): Promise<void> => {
  const { keys, problems } = readKeys()
  const odd = problems.map(problem => ` ${problem}.`).join('')
  const [inUse, other] = keys
  if (!other) {
    if (odd) console.log(`Credential keys: there is only one.${odd}`)
    return
  }
  const { uses: [now, old], neither } = await keyUse(keys)
  const counts = ({ devices, unseen, waiting }: Use) =>
    `${devices} devices (${unseen} not seen for ${KEY_TROUBLE_DAYS} days), ${waiting} open invitations and requests`
  // The go-ahead for the last step, in which the key in CREDENTIAL_PEPPER goes. Before
  // the second is in use nobody has moved, so that nothing is on it says nothing.
  const begun = inUse.setting === 'CREDENTIAL_PEPPER_NEXT'
  const sure = inUse.mark && !problems.length && old.known
  console.log(`Credential keys. In use (${now.name}): ${counts(now)}. Other (${old.name}): ${counts(old)}. On neither: ${neither} devices.${odd} ` + (
    neither ? `A key is missing for ${neither} devices. Keep both keys.`
      : !begun ? 'CREDENTIAL_PEPPER_NEXT is accepted but not in use. Keep both keys.'
        : old.devices || old.waiting || !sure ? 'Keep both keys.'
          : `Nothing needs the other key any more (${old.name}).`))
}

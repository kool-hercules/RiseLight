import { query } from './db'
import type { AuthContext } from './server'
import type { NewConnection, SignInProvider } from '../../../types/monitor'

const SHOWN_FOR_DAYS = 14

/** How this device's person signs in, if they connected an account. Like the notices, never a reason to fail. */
export const signsInWith = async ({ member }: AuthContext): Promise<SignInProvider | null> => {
  if (!member) return null
  const [row] = await query<{ provider: SignInProvider }>(
    'select i.provider from members m join account_identities i on i.account_id = m.account_id where m.id = $1', [member.id]).catch(() => [])
  return row?.provider ?? null
}

/**
 * Accounts connected lately that still are: to this person, or to someone they
 * manage. Whoever connects one to a phone that isn't theirs could come back
 * with it, so its owner hears of it on every device, the one it was done on
 * included. Comes with the list of nurseries, which must never fail for it.
 */
export const newConnections = async ({ device, member }: AuthContext): Promise<NewConnection[]> => {
  if (!member) return []
  try {
    const rows = await query<{ id: string; provider: NewConnection['provider']; at: string; name: string; you: boolean; here: boolean }>(
      `select e.id, e.detail->>'provider' as provider, e.at, m.display_name as name, m.id = $2 as you,
              coalesce(e.actor_device_id = $3, false) as here
         from family_events e
         join members m on m.id = e.subject_member_id and m.removed_at is null and m.account_id is not null
        where e.household_id = $1 and e.at > now() - make_interval(days => $5) and e.kind = 'account_connected'
          and (m.id = $2 or family_role_manages($4::member_role, m.access_role))
          and not exists (select 1 from family_events later
                           where later.household_id = $1 and later.id > e.id and later.subject_member_id = m.id
                             and later.kind = 'account_disconnected')
        order by e.id`,
      [device.household_id, member.id, device.id, member.access_role, SHOWN_FOR_DAYS]
    )
    return rows.map(({ id, provider, at, name, you, here }) => ({ id: Number(id), provider, at, memberName: name, you, here }))
  } catch (error) {
    console.error('Reading new connections failed', error instanceof Error ? error.message : 'Unknown error')
    return []
  }
}

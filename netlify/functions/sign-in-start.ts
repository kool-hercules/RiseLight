import { endpoint, clientIp, HttpError, json, only, readJson } from './_lib/http'
import { query } from './_lib/db'
import { authenticate, credentialHash, enforceRateLimit, isSecret, opaqueSecret, type AuthContext } from './_lib/server'
import { can, type MemberRole } from './_lib/permissions'
import { authorizeUrl, isProvider, providersFor, stateHash } from './_lib/signIn'
import { checkWait, ownAccountWait } from './_lib/newDevices'
import type { SignInStart } from '../../types/monitor'

/**
 * People of this family who may do or see more than the one connecting, and
 * have no account yet. If one of them is the same person, their phone has to
 * go first: this device can join them later, but never the other way round
 * (see connect_account in 0005).
 */
const whoShouldGoFirst = async ({ member, actor }: AuthContext) => {
  const people = await query<{ name: string; access_role: MemberRole; device_names: string[] }>(
    `select o.display_name as name, o.access_role::text as access_role,
            array(select d.display_name from devices d where d.member_id = o.id and d.revoked_at is null order by d.created_at) as device_names
       from members me
       join members o on o.household_id = me.household_id and o.id <> me.id
      where me.id = $1 and me.account_id is null
        and o.removed_at is null and o.account_id is null and o.access_role <> 'sitter'
        and exists (select 1 from devices d where d.member_id = o.id and d.revoked_at is null)
        and (o.access_role = me.access_role or family_role_manages(o.access_role, me.access_role))
        and not exists (select member_nursery_ids(me.id) except select member_nursery_ids(o.id))
        and (o.access_role <> me.access_role or exists (select member_nursery_ids(o.id) except select member_nursery_ids(me.id)))
      order by family_role_manages(o.access_role, 'admin') desc, family_role_manages(o.access_role, 'caregiver') desc, o.created_at`,
    [member!.id]
  )
  const seesDevices = can(actor, 'family.view_devices')
  return people.map(({ name, access_role, device_names }) => ({
    name, accessRole: access_role, ...(seesDevices && { deviceNames: device_names })
  }))
}

// GET  /account-sign-in   which buttons to show
// POST /account-sign-in   { provider, deviceSecret, notListed? } where to send the browser.
//      From a linked device it connects an account to that device's person;
//      without a credential it is for linking this device. `notListed`: they
//      said that none of the people we named is them.
export default endpoint(async (request, context) => {
  only(request, ['GET', 'POST'])
  const providers = providersFor(request)
  if (request.method === 'GET') return json({ providers })

  const body = await readJson<{ provider?: unknown; deviceSecret?: unknown; notListed?: unknown }>(request)
  if (!isProvider(body.provider) || !providers.includes(body.provider)) throw new HttpError(404, 'That way to sign in is not available')
  if (!isSecret(body.deviceSecret)) throw new HttpError(400, 'A device secret is required')
  await enforceRateLimit(`sign-in-start:${clientIp(request, context)}`, 30)

  let connecting: string | null = null
  if (request.headers.has('authorization')) {
    const auth = await authenticate(request)
    // Whoever may add devices of their own.
    if (!can(auth.actor, 'invite.own_device')) throw new HttpError(403, 'This device cannot connect an account')
    // Before anybody signs in for nothing. Checked again when it is finished.
    await checkWait(ownAccountWait(auth.device.id))
    connecting = auth.device.id
    if (body.notListed !== true) {
      const people = await whoShouldGoFirst(auth)
      if (people.length) return json({ status: 'start_elsewhere', people } satisfies SignInStart)
    }
  }

  const state = opaqueSecret()
  await query('delete from account_sign_ins where expires_at <= now()')
  await query(
    'insert into account_sign_ins (provider, state_hash, device_secret_hash, connecting_device_id) values ($1, $2, $3, $4)',
    [body.provider, stateHash(state), credentialHash(body.deviceSecret), connecting]
  )
  return json({ status: 'started', url: await authorizeUrl(body.provider, state) } satisfies SignInStart, 201)
})

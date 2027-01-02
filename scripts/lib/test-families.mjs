// The made-up families of the test copy (docs/test-site.md). Nobody here exists. Their
// IDs are fixed, and their devices' secrets are made from TEST_DEVICES_KEY, which only
// this computer has, so this public file lets nobody in. Not from CREDENTIAL_PEPPER: they
// have to stay the same while that is being replaced, as real devices' do.
import { createHmac, randomBytes } from 'node:crypto'

const id = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`

/** In LIVEKIT_HOUSEHOLDS on the test copy: a family that doesn't exist, so that nobody gets LiveKit. */
export const NOBODY = id(999999)

/** `seen`: how long ago, as Postgres says it. `rooms`: only these, for a member. */
export const FAMILIES = [
  {
    id: id(100), name: 'The Testers',
    rooms: [{ id: id(110), name: 'Moon room' }, { id: id(120), name: 'Star room' }],
    members: [
      { id: id(130), name: 'Parent One', role: 'owner' },
      { id: id(140), name: 'Parent Two', role: 'admin' },
      { id: id(150), name: 'Babysitter', role: 'sitter', rooms: [id(110)], until: '300 days' }
    ],
    devices: {
      'moon-ipad': { id: id(111), name: 'Moon room iPad', room: id(110), seen: '1 minute' },
      // Off for days.
      'star-ipad': { id: id(121), name: 'Star room iPad', room: id(120), seen: '3 days' },
      owner: { id: id(131), name: 'Parent One’s phone', room: id(110), member: id(130), seen: '1 hour' },
      admin: { id: id(141), name: 'Parent Two’s phone', room: id(110), member: id(140), seen: '2 hours' },
      sitter: { id: id(151), name: 'Babysitter’s phone', room: id(110), member: id(150), seen: '1 day' }
    },
    // Open for a week after each fill, the longest the app offers.
    invite: { id: id(160), by: 'owner', role: 'caregiver', label: 'Grandparent', open: '7 days' }
  },
  {
    id: id(200), name: 'The Others',
    rooms: [{ id: id(210), name: 'Cloud room' }],
    members: [{ id: id(230), name: 'Other Parent', role: 'owner' }],
    devices: {
      'cloud-ipad': { id: id(211), name: 'Cloud room iPad', room: id(210), seen: '1 minute' },
      other: { id: id(231), name: 'Other Parent’s phone', room: id(210), member: id(230), seen: '1 hour' }
    }
  }
]

/** Every made-up device by its short name, with what the app keeps on it and the rooms it may see. */
export const devicesFor = key => Object.fromEntries(FAMILIES.flatMap(family => Object.entries(family.devices).map(([name, device]) => {
  const member = family.members.find(({ id }) => id === device.member)
  const role = member ? ['owner', 'admin'].includes(member.role) ? 'owner' : 'viewer' : 'monitor'
  const mayWatch = member ? member.rooms ?? family.rooms.map(room => room.id) : [device.room]
  return [name, {
    credential: {
      deviceId: device.id, secret: secretFor(key, device.id), role, monitorId: device.room, householdId: family.id, displayName: device.name
    },
    rooms: family.rooms.filter(room => mayWatch.includes(room.id)).map(room => room.name)
  }]
})))

const made = (key, what) => createHmac('sha256', key).update(`made-up ${what}`).digest()
const secretFor = (key, deviceId) => made(key, `device ${deviceId}`).toString('base64url')

/** What opens the made-up invitation: the link's secret, and the code to read out loud. */
export const inviteFor = key => ({
  token: made(key, 'invitation link').toString('base64url'),
  // Digits only, which the app's alphabet has too.
  code: [...made(key, 'invitation code').subarray(0, 10)].map(byte => byte % 10).join('')
})

/**
 * Puts the made-up families as they should be, in one transaction. Whatever was changed
 * about them is gone; families that somebody set up by hand stay.
 */
export const fill = async (client, pepper, key) => {
  // As credentialHash() in netlify/functions/_lib/server.ts.
  const hash = secret => createHmac('sha256', pepper).update(secret).digest('hex')
  const devices = devicesFor(key)
  await client.query('begin')
  try {
    await client.query('delete from households where id = any($1::uuid[])', [FAMILIES.map(family => family.id)])
    for (const family of FAMILIES) {
      await client.query('insert into households (id, display_name) values ($1, $2)', [family.id, family.name])
      for (const [order, room] of family.rooms.entries()) {
        await client.query('insert into monitors (id, household_id, room_name, display_name, sort_order) values ($1, $2, $3, $4, $5)',
          [room.id, family.id, `monitor-${randomBytes(32).toString('base64url')}`, room.name, order])
      }
      for (const { id, name, role, rooms = [], until = null } of family.members) {
        await client.query(
          'insert into members (id, household_id, display_name, access_role, access_expires_at) values ($1, $2, $3, $4, now() + $5::interval)',
          [id, family.id, name, role, until])
        for (const room of rooms) await client.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [id, room])
      }
      for (const [short, { id, name, room, member = null, seen }] of Object.entries(family.devices)) {
        await client.query(
          `insert into devices (id, household_id, monitor_id, member_id, display_name, kind, credential_hash, last_seen_at, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, now() - $8::interval, now() - interval '30 days')`,
          [id, family.id, room, member, name, member ? 'member' : 'nursery', hash(devices[short].credential.secret), seen])
      }
      if (family.invite) {
        const { id, by, role, label, open } = family.invite
        const { token, code } = inviteFor(key)
        const sender = family.devices[by]
        await client.query(
          `insert into pairing_invites (id, household_id, created_by_device_id, created_by_member_id, invite_hash, short_code_hash,
                                        purpose, grant_role, label, expires_at)
           values ($1, $2, $3, $4, $5, $6, 'member', $7, $8, now() + $9::interval)`,
          [id, family.id, sender.id, sender.member, hash(token), hash(`invite-code:${code}`), role, label, open])
      }
    }
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  }
}

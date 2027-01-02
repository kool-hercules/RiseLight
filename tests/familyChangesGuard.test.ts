import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

// Whatever changes what GET /nurseries tells, or who may ask it, has to call
// familyChanges() (netlify/functions/_lib/familyMark.ts), or other phones show
// the old state for up to an hour. Nothing else would notice that it is
// missing, so this finds everything that writes to the database.
//
// It fails for you? Call familyChanges() before the new write. Only if no list
// of any phone depends on it, say why here.

const FUNCTIONS = 'netlify/functions'
const read = (path: string) => readFileSync(path, 'utf8')

/** What a piece of SQL writes to. Not `for update`, `do update set` or a trigger's `update of`. */
const tablesIn = (sql: string): string[] =>
  [...sql.replace(/--.*$/gm, '').matchAll(/\b(insert) into (\w+)|\b(delete) from (\w+)|\b(update) (?!set\b)(\w+)(?: (?!set\b)\w+)?\s+set\b/gi)]
    .map(found => found.slice(1).filter(Boolean).join(' ').toLowerCase())

/** The database's own functions that write, by themselves or through another. */
const writingFunctions = (): Set<string> => {
  const bodies = new Map<string, string>()
  for (const file of readdirSync('db/migrations').sort()) {
    for (const [, name, body] of read(`db/migrations/${file}`).matchAll(/create (?:or replace )?function (\w+)\(.*?\$\$(.*?)\$\$/gs)) bodies.set(name, body)
  }
  const writing = new Set([...bodies].filter(([, body]) => tablesIn(body).length).map(([name]) => name))
  for (let before = -1; before !== writing.size;) {
    before = writing.size
    for (const [name, body] of bodies) if ([...writing].some(other => new RegExp(`\\b${other}\\(`).test(body))) writing.add(name)
  }
  return writing
}

/** Writes that need no mark from the file they are in. Each one by itself, so that another in the same file is still found. */
const NEEDS_NONE: Record<string, { writes: string[]; why: string }> = {
  'monitor-bootstrap.ts': { writes: ['insert devices', 'insert households', 'insert monitors'], why: 'A new family: nobody has a list of it yet.' },
  'pairing-invites.ts': { writes: ['insert pairing_invites', 'update pairing_invites'], why: 'A code that waits is on no list. Whoever it lets in comes through pairing-requests.ts.' },
  'pairing-redeem.ts': { writes: ['insert pairing_requests', 'update pairing_invites'], why: 'So is a request, until somebody answers it there.' },
  'sign-in-start.ts': { writes: ['delete account_sign_ins', 'insert account_sign_ins'], why: 'A sign-in under way changes nothing until sign-in-finish.ts.' },
  'sign-in-callback.ts': { writes: ['update account_sign_ins'], why: 'The same.' },
  '_lib/signIn.ts': { writes: ['delete account_sign_ins'], why: 'The same. Part of a statement of account.ts or family-devices.ts.' },
  '_lib/accountNotices.ts': {
    writes: ['disconnect_account', 'insert family_events', 'remove_member', 'remove_nursery', 'revoke_device', 'rotate_nursery_rooms', 'update devices', 'update pairing_invites', 'update pairing_requests'],
    why: 'Undoing and confirming a connection: account.ts marks the family before it calls either.'
  },
  '_lib/notices.ts': {
    writes: ['delete notice_choices', 'delete push_addresses', 'forget_old_notices', 'forget_phones', 'insert notice_choices', 'save_push_address', 'take_room_notice', 'update room_notices'],
    why: 'What a phone chose and where it is told are on no list. What an iPad says of alerts is, and comes with every answer.'
  },
  '_lib/additions.ts': { writes: ['insert family_events'], why: 'That somebody knows a new device: account.ts marks the family before it.' },
  '_lib/presence.ts': { writes: ['update devices'], why: 'Only when an iPad was last seen, which comes with every answer.' },
  '_lib/server.ts': { writes: ['consume_monitor_rate_limit', 'insert api_rate_limits', 'update devices'], why: 'Only when a device last asked and with which version, the key its link is kept with, and the counts for the limits.' }
}

const functions = writingFunctions()
const files = [...readdirSync(FUNCTIONS), ...readdirSync(`${FUNCTIONS}/_lib`).map(file => `_lib/${file}`)].filter(file => file.endsWith('.ts'))
const codeOf = (file: string): string => read(`${FUNCTIONS}/${file}`).replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '')
const writesIn = (file: string): string[] => {
  const code = codeOf(file)
  return [...new Set([...tablesIn(code), ...[...functions].filter(name => new RegExp(`(?:select|from|,|\\()\\s*${name}\\(`).test(code))])].sort()
}

it('knows the database functions that write', () => {
  for (const name of ['rename_nursery', 'remove_nursery', 'claim_nursery', 'revoke_lost_device', 'sign_out_device', 'connect_account', 'complete_sign_in', 'decide_join_request', 'rotate_nursery_rooms']) {
    expect(functions).toContain(name)
  }
  for (const name of ['member_nursery_ids', 'family_can_grant', 'lock_family_actor']) expect(functions).not.toContain(name)
})

it.each(files.map(file => [file, writesIn(file)] as const).filter(([, writes]) => writes.length))('%s marks the family, or needs not to', (file, writes) => {
  if (/\bfamilyChanges\(/.test(codeOf(file))) return expect(NEEDS_NONE).not.toHaveProperty([file])
  expect({ file, writes }).toEqual({ file, writes: NEEDS_NONE[file]?.writes ?? 'familyChanges() before them' })
})

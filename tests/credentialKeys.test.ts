import { spawnSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { credentialHash, credentialHashes, credentialKeys, keyInUse, numberOf } from '../netlify/functions/_lib/credentialKeys'
import { authorizeUrl, provenSubject } from '../netlify/functions/_lib/signIn'
import { describeKey, hashWith, newKey } from '../scripts/lib/credential-key.mjs'

const FIRST = 'a-first-key-with-enough-entropy'
const set = (key?: string, next?: string, use?: string) => {
  vi.stubEnv('CREDENTIAL_PEPPER', key ?? '')
  vi.stubEnv('CREDENTIAL_PEPPER_NEXT', next ?? '')
  vi.stubEnv('CREDENTIAL_PEPPER_USE_NEXT', use ?? '')
}
const inOrder = () => credentialKeys().map(({ secret }) => secret)
const error = vi.spyOn(console, 'error')
beforeEach(() => { error.mockReset().mockImplementation(() => undefined) })
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('any key from before', () => {
  // How every hash was made until keys could be replaced.
  const before = (key: string, text: string) => createHmac('sha256', key).update(text).digest('hex')
  const hex = fc.string({ unit: fc.constantFrom(...'0123456789abcdef'), minLength: 64, maxLength: 64 })
  const anyKey = fc.oneof(
    fc.string({ minLength: 1, unit: 'binary' }), fc.base64String({ minLength: 40 }), hex,
    hex.map(text => `riselight_${text}`), hex.map(text => `${text}_2026`), fc.tuple(hex, hex).map(([a, b]) => `${a}_${b.slice(0, 8)}`),
    hex.map(text => `rlkey_${text}`), fc.tuple(hex, hex).map(([a, b]) => `rlkey_${a}_${b.slice(0, 8)}`), fc.constantFrom(' ', '\n', '0', 'null', `"${'a'.repeat(64)}"`)
  ).filter(key => !key.includes('\0'))

  it('goes on working exactly as it did, and while another is accepted or in use', () => {
    const [made, secret] = [newKey(), 'a-device-secret']
    fc.assert(fc.property(anyKey, fc.constantFrom('', 'yes'), (key, use) => {
      set(key, '', use)
      expect(credentialHash(secret)).toBe(before(key, secret))
      expect(credentialHashes(secret)).toEqual([before(key, secret)])
      expect(keyInUse()).toBe(key)
      for (const settings of [[key, made], [key, made, '1'], [key, 'something-else'], [made, key]]) {
        // As the second one, nothing but spaces counts as empty.
        if (settings[1] === key && !key.trim()) continue
        set(...settings as [string])
        expect(credentialHashes(secret)).toContain(before(key, secret))
      }
    }), { numRuns: 1_000, examples: [[`riselight_${'ab'.repeat(32)}`, '']] })
  })

  it('stays the one in use until the other is switched on, though a part of it looks like ours', () => {
    for (const key of [`riselight_${'ab'.repeat(32)}`, `${'ab'.repeat(32)}_20260101`, `my_${'ab'.repeat(40)}`]) {
      set(key, newKey())
      expect(inOrder()[0]).toBe(key)
      expect(error).not.toHaveBeenCalled()
    }
  })
})

describe('which keys count', () => {
  const [a, b, test] = [newKey(), newKey(), newKey({ forTest: true })]
  const cut = a.slice(0, -1)
  it.each([
    ['the first key alone', [FIRST], [FIRST]],
    ['a made one alone', [a], [a]],
    ['a next one, accepted', [FIRST, a], [FIRST, a]],
    ['a next one, in use', [FIRST, a, '1'], [a, FIRST]],
    ['two made ones', [a, b, '1'], [b, a]],
    ['the same twice', [a, a], [a]],
    ['two for a test copy', [test, a, '1'], [a, test]],
    ['spaces around a made one', [` ${a}\n`], [a]],
    ['spaces in the first key, which always counted', [` ${FIRST}\n`], [` ${FIRST}\n`]]
  ])('%s', (_what, settings, expected) => {
    set(...settings as [string])
    expect(inOrder()).toEqual(expected)
    expect(error).not.toHaveBeenCalled()
  })

  it.each([
    ['a next one cut short', [FIRST, cut, '1'], [FIRST, cut], 'CREDENTIAL_PEPPER_NEXT is damaged'],
    ['a next one with a letter changed', [FIRST, a.replace(/.(?=_[^_]*$)/, last => last === '0' ? '1' : '0'), '1'], [FIRST, expect.any(String)], 'CREDENTIAL_PEPPER_NEXT is damaged'],
    ['what npm prints along with it', [FIRST, `> riselight@1.0.0 new-credential-key\n${a}`, '1'], [FIRST, expect.any(String)], 'CREDENTIAL_PEPPER_NEXT is damaged'],
    ['quotes around it', [FIRST, `"${a}"`, '1'], [FIRST, `"${a}"`], 'CREDENTIAL_PEPPER_NEXT is damaged'],
    ['a next one that openssl made', [FIRST, 'another-key-without-a-mark', '1'], [FIRST, 'another-key-without-a-mark'], 'not made with'],
    ['the old one left as the next', [a, FIRST], [a, FIRST], 'not made with'],
    ['the old one left as the next, and switched on', [a, FIRST, '1'], [a, FIRST], 'not made with'],
    ['no key but a next one', ['', a], [a], 'CREDENTIAL_PEPPER is missing'],
    ['a damaged key beside the old one', [cut, FIRST], [FIRST, cut], 'CREDENTIAL_PEPPER is damaged'],
    ['a damaged key beside a made one', [cut, b], [b, cut], 'CREDENTIAL_PEPPER is damaged'],
    ['a switch that is neither on nor off', [FIRST, a, 'yes'], [FIRST, a], 'USE_NEXT is not 1'],
    ['a switch that is 0', [FIRST, a, '0'], [FIRST, a], 'USE_NEXT is not 1'],
    ['a switch without a next one', [a, '', '1'], [a], 'USE_NEXT is 1, but'],
    ['a switch with the same twice', [a, a, '1'], [a], 'USE_NEXT is 1, but']
  ])('goes on with what is right, and never logs the key: %s', async (_what, settings, expected, problem) => {
    set(...settings as [string])
    // As new as a function that has just started: each problem is said once.
    vi.resetModules()
    const fresh = await import('../netlify/functions/_lib/credentialKeys')
    for (let time = 0; time < 2; time++) expect(fresh.credentialKeys().map(({ secret }) => secret)).toEqual(expected)
    const texts = error.mock.calls.map(([text]) => text as string)
    expect(texts.filter(text => text.includes(problem))).toHaveLength(1)
    for (const [text] of error.mock.calls) {
      expect(text).toMatch(/^Credential key: CREDENTIAL_PEPPER.*docs\/KEYS\.md$/)
      for (const key of [FIRST, a, 'another-key']) expect(text).not.toContain(key.slice(0, 20))
    }
  })

  it.each([[[]], [['', '  ', '1']]])('has none at all: no answer, which is no refusal', settings => {
    set(...settings as string[])
    expect(() => credentialHash('x')).toThrow('Missing CREDENTIAL_PEPPER')
  })
})

it('marks what a made key hashes, and leaves the first key’s as they were', () => {
  const made = newKey()
  set(FIRST, made)
  const [bare, marked] = credentialHashes('secret')
  expect(bare).toMatch(/^[0-9a-f]{64}$/)
  expect(marked).toMatch(/^[0-9a-f]{8}:[0-9a-f]{64}$/)
  expect(credentialHash('secret')).toBe(bare)
  set(FIRST, made, '1')
  expect(credentialHash('secret')).toBe(marked)
})

// Google's answer is made up elsewhere (signInHandlers.test.ts), so here is
// what it gets to see: RFC 7636 allows a verifier these characters only.
it.each([['the first key', FIRST], ['a made key', newKey()]])('sends Google a proof it can read, with %s', async (_what, key) => {
  set(key)
  for (const [name, value] of Object.entries({ URL: 'https://riselight.test', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' })) vi.stubEnv(name, value)
  const sent = vi.fn(async (_url: string, _init: RequestInit) => new Response('', { status: 400 }))
  vi.stubGlobal('fetch', sent)
  const asked = new URL(await authorizeUrl('google', 'the-state')).searchParams
  await expect(provenSubject('google', 'the-state', 'code')).rejects.toThrow('Token request answered 400')
  const [[to, { body }]] = sent.mock.calls
  expect(to).toBe('https://oauth2.googleapis.com/token')
  const verifier = new URLSearchParams(body as string).get('code_verifier')!
  expect(verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/)
  expect(asked.get('code_challenge')).toBe(createHash('sha256').update(verifier).digest('base64url'))
  expect(asked.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(asked.get('nonce')).toMatch(/^[0-9a-f]{64}$/)
  // As it was before there were marks.
  expect(verifier).toBe(createHmac('sha256', key).update('sign-in-verifier:the-state').digest('hex'))
})

describe('the script', () => {
  // Stand-ins: the tests never touch the real clipboard.
  const bin = mkdtempSync(join(tmpdir(), 'riselight-clipboard-'))
  afterAll(() => rmSync(bin, { recursive: true }))
  const clipboard = (copy: string, paste: string) => {
    for (const [name, line] of [['pbcopy', copy], ['pbpaste', paste]]) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${line}\n`)
      chmodSync(join(bin, name), 0o755)
    }
  }
  const run = (what: string, input = '', ...options: string[]) => spawnSync(process.execPath, ['scripts/credential-key.mjs', what, ...options],
    { input, encoding: 'utf8', env: { PATH: `${bin}:/bin:/usr/bin`, BOARD: join(bin, 'board') } })

  it('puts a new key on the clipboard, and says its mark but never the key', () => {
    clipboard('cat > "$BOARD"', 'cat "$BOARD"')
    const { status, stdout } = run('new')
    const key = spawnSync(join(bin, 'pbpaste'), { encoding: 'utf8', env: { BOARD: join(bin, 'board'), PATH: '/bin' } }).stdout
    set(key)
    expect(credentialKeys()[0].mark).toMatch(/^[0-9a-f]{8}$/)
    expect(status).toBe(0)
    expect(stdout).toContain('The new key is on the clipboard.')
    expect(stdout).toContain(`mark ${credentialKeys()[0].mark}.`)
    expect(stdout).not.toContain(key.slice(6, 20))
  })

  it.each([
    ['stays empty', 'cat > /dev/null', 'true'],
    ['keeps what was there', 'cat > /dev/null', 'echo something'],
    ['can’t be read', 'cat > /dev/null', 'exit 1'],
    ['doesn’t take it', 'exit 1', 'true']
  ])('fails loudly when the clipboard %s', (_what, copy, paste) => {
    clipboard(copy, paste)
    const { status, stdout, stderr } = run('new')
    expect([status, stdout]).toEqual([1, ''])
    expect(stderr).toMatch(/^NO KEY WAS MADE/)
    expect(stderr).not.toContain('rlkey_')
  })

  it('makes one for a test copy, which starts like all its settings', () => {
    const { stdout } = run('new', '', '--print', '--test')
    expect(stdout).toMatch(/^test-rlkey_/)
    set(stdout)
    expect(credentialKeys()[0].mark).toMatch(/^[0-9a-f]{8}$/)
    expect(describeKey(stdout).text).toContain(credentialKeys()[0].mark)
    // Without its start, or cut short, it is no whole key: one for a test never becomes another.
    for (const damaged of [stdout.slice('test-'.length), stdout.slice(0, -1), `test-${newKey()}`]) {
      expect(describeKey(damaged)).toEqual({ ok: false, text: expect.stringContaining('damaged') })
      set(stdout, damaged, '1')
      expect(inOrder()).toEqual([stdout, damaged])
    }
  })

  it('takes no option it doesn’t know', () => {
    expect(run('new', '', '--tset').status).toBe(1)
    expect(run('constructor').status).toBe(1)
  })

  it('prints a new key each time and nothing else, when asked to', () => {
    const [one, other] = [run('new', '', '--print'), run('new', '', '--print')]
    expect(one.stderr).toBe('')
    expect(one.stdout).not.toBe(other.stdout)
    set(one.stdout)
    expect(inOrder()).toEqual([one.stdout])
  })

  it('hashes as the server does, for the test copy', () => {
    const made = newKey({ forTest: true })
    for (const key of [FIRST, ` ${FIRST}\n`, newKey(), made, ` ${made}\n`, made.slice(0, -1)]) {
      set(key)
      expect(hashWith(key, 'secret')).toBe(credentialHash('secret'))
    }
  })

  it('names a key as the server does, and never shows it', () => {
    const made = newKey()
    set(made, FIRST)
    const [{ mark }, firstKey] = credentialKeys()
    const first = numberOf(firstKey)
    expect(describeKey(made)).toEqual({ ok: true, text: expect.stringContaining(` ${mark}.`) })
    expect(describeKey(FIRST)).toEqual({ ok: true, text: expect.stringContaining(` ${first}.`) })
    for (const key of [made, FIRST, made.slice(0, 60), `${FIRST}\n`]) expect(run('check', key).stdout).not.toContain(key.trim().slice(0, 20))
    expect(run('check', made.slice(0, 60)).status).toBe(1)
    expect(run('check', '').status).toBe(1)
    expect(run('check', `${FIRST}\n`).stdout).toContain('space or an empty line')
  })
})

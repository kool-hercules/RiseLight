import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { credentialHash, credentialHashes, credentialKeys, heldKeys } from '../netlify/functions/_lib/credentialKeys'
import { describeKey, newKey } from '../scripts/lib/credential-key.mjs'

const FIRST = 'a-first-key-with-enough-entropy'
const set = (key?: string, next?: string, use?: string) => {
  vi.stubEnv('CREDENTIAL_PEPPER', key ?? '')
  vi.stubEnv('CREDENTIAL_PEPPER_NEXT', next ?? '')
  vi.stubEnv('CREDENTIAL_PEPPER_USE_NEXT', use ?? '')
}
const inOrder = () => credentialKeys().map(({ secret }) => secret)
const error = vi.spyOn(console, 'error')
beforeEach(() => { error.mockReset().mockImplementation(() => undefined) })
afterEach(() => { vi.unstubAllEnvs() })

describe('which keys count', () => {
  const [a, b] = [newKey(), newKey()]
  it.each([
    ['the first key alone', [FIRST], [FIRST]],
    ['a made one alone', [a], [a]],
    ['a next one, accepted', [FIRST, a], [FIRST, a]],
    ['a next one, in use', [FIRST, a, '1'], [a, FIRST]],
    ['the old one left as the next', [a, FIRST], [a, FIRST]],
    ['two made ones', [a, b, '1'], [b, a]],
    ['the same twice', [a, a, '1'], [a]],
    ['a switch without a next one', [a, '', '1'], [a]],
    ['spaces around a made one', [` ${a}\n`], [a]],
    ['spaces in the first key, which always counted', [` ${FIRST}\n`], [` ${FIRST}\n`]]
  ])('%s', (_what, settings, expected) => {
    set(...settings as [string])
    expect(inOrder()).toEqual(expected)
    expect(error).not.toHaveBeenCalled()
  })

  it.each([
    ['a next one cut short', [FIRST, a.slice(0, -1), '1'], [FIRST]],
    ['a next one with a letter changed', [FIRST, a.replace(/.(?=_[^_]*$)/, last => last === '0' ? '1' : '0'), '1'], [FIRST]],
    ['what npm prints along with it', [FIRST, `> riselight@1.0.0 new-credential-key\n${a}`, '1'], [FIRST]],
    ['quotes around it', [FIRST, `"${a}"`, '1'], [FIRST]],
    ['a next one that openssl made', [FIRST, 'another-key-without-a-mark', '1'], [FIRST]],
    ['no key but a next one', ['', a], [a]],
    ['a damaged key beside the old one', [a.slice(1), FIRST], [FIRST]],
    ['a switch that is neither on nor off', [FIRST, a, 'yes'], [FIRST, a]]
  ])('goes on with what is right, and never logs the key: %s', (_what, settings, expected) => {
    set(...settings as [string])
    expect(inOrder()).toEqual(expected)
    expect(inOrder()).toEqual(expected)
    for (const [text] of error.mock.calls) {
      expect(text).toMatch(/^Credential key: CREDENTIAL_PEPPER.*docs\/KEYS\.md$/)
      for (const key of [FIRST, a, 'another-key']) expect(text).not.toContain(key.slice(0, 20))
    }
  })

  it.each([[[]], [['  ']], [[a.slice(0, 40)]], [['', a.slice(0, 40), '1']]])('has none without a whole one: no answer, which is no refusal', settings => {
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

describe('the script', () => {
  const run = (what: string, input = '') => spawnSync('node', ['scripts/credential-key.mjs', what], { input, encoding: 'utf8' })

  it('prints a new key each time and nothing else', () => {
    const [one, other] = [run('new'), run('new')]
    expect(one.stderr).toBe('')
    expect(one.stdout).not.toBe(other.stdout)
    set(one.stdout)
    expect(inOrder()).toEqual([one.stdout])
  })

  it('names a key as the server does, and never shows it', () => {
    const made = newKey()
    set(made, FIRST)
    const { marks: [mark], first } = heldKeys()
    expect(describeKey(made)).toEqual({ ok: true, text: expect.stringContaining(` ${mark}.`) })
    expect(describeKey(FIRST)).toEqual({ ok: true, text: expect.stringContaining(` ${first}.`) })
    for (const key of [made, FIRST, made.slice(0, 60), `${FIRST}\n`]) expect(run('check', key).stdout).not.toContain(key.trim().slice(0, 20))
    expect(run('check', made.slice(0, 60)).status).toBe(1)
    expect(run('check', '').status).toBe(1)
    expect(run('check', `${FIRST}\n`).stdout).toContain('space or an empty line')
  })
})

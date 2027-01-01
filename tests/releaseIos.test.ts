import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { gitProblems, marketingVersion, missingEntitlements, resolveApiBase } from '../scripts/release-ios-checks.mjs'

const root = join(__dirname, '..')
const read = (path: string): string => readFileSync(join(root, path), 'utf8')

describe('release:ios API base', () => {
  it('is required: no silent fallback to production', () => {
    expect(() => resolveApiBase(undefined)).toThrow(/Set NUXT_PUBLIC_MONITOR_API_BASE/)
    expect(() => resolveApiBase('')).toThrow(/Set NUXT_PUBLIC_MONITOR_API_BASE/)
    expect(() => resolveApiBase('   ')).toThrow(/Set NUXT_PUBLIC_MONITOR_API_BASE/)
  })

  it('must be an https origin', () => {
    expect(() => resolveApiBase('riselight.netlify.app')).toThrow(/not a URL/)
    expect(() => resolveApiBase('http://riselight.netlify.app')).toThrow(/must be https/)
    expect(() => resolveApiBase('https://riselight.netlify.app/api')).toThrow(/origin only/)
    expect(() => resolveApiBase('https://riselight.netlify.app/?x=1')).toThrow(/origin only/)
    expect(() => resolveApiBase('https://user:pass@riselight.netlify.app')).toThrow(/origin only/)
  })

  it('returns the origin without a trailing slash', () => {
    expect(resolveApiBase('https://riselight.netlify.app')).toBe('https://riselight.netlify.app')
    expect(resolveApiBase(' https://riselight.netlify.app/ ')).toBe('https://riselight.netlify.app')
    expect(resolveApiBase('https://deploy-preview-3--riselight.netlify.app')).toBe('https://deploy-preview-3--riselight.netlify.app')
  })
})

describe('release:ios git gate', () => {
  const clean = { branch: 'main', porcelain: '', head: 'a'.repeat(40), originMain: 'a'.repeat(40) }

  it('passes a clean main that matches origin/main', () => {
    expect(gitProblems(clean)).toEqual([])
  })

  it('refuses another branch or a detached HEAD', () => {
    expect(gitProblems({ ...clean, branch: 'feature/x' })).toEqual(['on branch "feature/x", not main'])
    expect(gitProblems({ ...clean, branch: '' })).toEqual(['on branch "(detached HEAD)", not main'])
  })

  it('refuses uncommitted and untracked files, listing a few', () => {
    const porcelain = [' M pages/monitor.vue', '?? notes.txt', ' M a', ' M b', ' M c', ' M d'].join('\n')
    const [problem] = gitProblems({ ...clean, porcelain })
    expect(problem).toContain('6 uncommitted or untracked change(s)')
    expect(problem).toContain('pages/monitor.vue')
    expect(problem).toContain('?? notes.txt')
    expect(problem).not.toContain(' M d')
    expect(problem).toMatch(/\.\.\.$/)
  })

  it('refuses a main that is ahead of or behind origin/main', () => {
    expect(gitProblems({ ...clean, head: 'b'.repeat(40) })).toEqual(['HEAD bbbbbbb is not origin/main aaaaaaa (pull, or push and merge first)'])
  })

  it('refuses when origin/main cannot be read', () => {
    expect(gitProblems({ ...clean, originMain: null })).toEqual(['could not read origin/main (is the remote reachable?)'])
  })

  it('reports every problem at once', () => {
    expect(gitProblems({ branch: 'x', porcelain: '?? y', head: 'b'.repeat(40), originMain: 'a'.repeat(40) })).toHaveLength(3)
  })
})

describe('release:ios entitlements', () => {
  const plist = (body: string) => `<?xml version="1.0"?><plist version="1.0"><dict>${body}</dict></plist>`

  it('passes an archive signed with Time Sensitive notifications', () => {
    expect(missingEntitlements(plist('<key>application-identifier</key><string>T.app</string><key>com.apple.developer.usernotifications.time-sensitive</key><true/><key>com.apple.developer.associated-domains</key><array><string>applinks:riselight.netlify.app</string></array><key>aps-environment</key><string>development</string>'))).toEqual([])
  })

  it('refuses one without it, or with it set to false', () => {
    expect(missingEntitlements(plist('<key>application-identifier</key><string>T.app</string><key>com.apple.developer.associated-domains</key><array><string>applinks:riselight.netlify.app</string></array><key>aps-environment</key><string>development</string>'))).toEqual(['com.apple.developer.usernotifications.time-sensitive'])
    expect(missingEntitlements(plist('<key>com.apple.developer.usernotifications.time-sensitive</key><false/><key>com.apple.developer.associated-domains</key><array><string>applinks:riselight.netlify.app</string></array><key>aps-environment</key><string>development</string>'))).toEqual(['com.apple.developer.usernotifications.time-sensitive'])
  })

  it('refuses one that would not open invitation links', () => {
    const timeSensitive = '<key>com.apple.developer.usernotifications.time-sensitive</key><true/><key>aps-environment</key><string>production</string>'
    expect(missingEntitlements(plist(timeSensitive))).toEqual(['com.apple.developer.associated-domains'])
    expect(missingEntitlements(plist(`${timeSensitive}<key>com.apple.developer.associated-domains</key><array><string>applinks:example.com</string></array>`))).toEqual(['com.apple.developer.associated-domains'])
  })

  it('refuses one that can’t get push notifications', () => {
    const others = '<key>com.apple.developer.usernotifications.time-sensitive</key><true/><key>com.apple.developer.associated-domains</key><array><string>applinks:riselight.netlify.app</string></array>'
    expect(missingEntitlements(plist(others))).toEqual(['aps-environment'])
    expect(missingEntitlements(plist(`${others}<key>aps-environment</key><string></string>`))).toEqual(['aps-environment'])
    expect(missingEntitlements(read('ios/App/App/App.entitlements'))).toEqual([])
  })
})

describe('app version', () => {
  it('accepts only MAJOR.MINOR.PATCH', () => {
    expect(marketingVersion({ version: '1.2.3' })).toBe('1.2.3')
    for (const version of [undefined, 3, '1.0', '1.0.0-beta.1', 'v1.0.0', '1.0.0.0']) {
      expect(() => marketingVersion({ version })).toThrow(/MAJOR\.MINOR\.PATCH/)
    }
  })

  it('comes from package.json, and the Xcode project agrees with it', () => {
    const version = marketingVersion(JSON.parse(read('package.json')))
    const project = read('ios/App/App.xcodeproj/project.pbxproj')
    const versions = [...project.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map(match => match[1])
    expect(versions.length).toBeGreaterThan(0)
    expect(new Set(versions)).toEqual(new Set([version]))
    // The plist reads the build setting rather than hardcoding a version.
    const plist = read('ios/App/App/Info.plist')
    expect(plist).toMatch(/<key>CFBundleShortVersionString<\/key>\s*<string>\$\(MARKETING_VERSION\)<\/string>/)
  })

  it('is what the release script archives with', () => {
    expect(read('scripts/release-ios.mjs')).toContain('`MARKETING_VERSION=${version}`')
  })
})

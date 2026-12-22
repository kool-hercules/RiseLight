// Builds a signed iOS archive and uploads it to App Store Connect (TestFlight).
//
//   NUXT_PUBLIC_MONITOR_API_BASE=https://riselight.netlify.app npm run release:ios
//   NUXT_PUBLIC_MONITOR_API_BASE=... npm run release:ios -- --no-upload  # export an .ipa locally only
//
// Needs Xcode signed in to the Apple Developer team (Xcode > Settings >
// Accounts); signing and provisioning are automatic. Environment:
//   NUXT_PUBLIC_MONITOR_API_BASE  API origin baked into the app (required, https)
//   RISELIGHT_TEAM_ID             Apple team ID (default: the project's team)
//   RISELIGHT_BUILD_NUMBER        starting CFBundleVersion (default: UTC YYMMDD.HHMMSS)
//
// Gates, before anything is built:
//   - uploads come only from a clean `main` that matches origin/main
//     (--no-upload builds skip this, for trying a branch on a device);
//   - `npm test` and the MonitorCore `swift test` pass.
//
// Version: CFBundleShortVersionString is package.json's "version", passed to
// Xcode as MARKETING_VERSION (tests/releaseIos.test.ts keeps the project's own
// MARKETING_VERSION equal to it for builds made from Xcode).
//
// Build numbers: App Store Connect is the authority. Uploads let Xcode manage
// the build number (manageAppVersionAndBuildNumber), which raises it above the
// latest build already uploaded, so two releases in the same second or a low
// override can never produce a duplicate or decreasing build.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gitProblems, marketingVersion, missingEntitlements, resolveApiBase } from './release-ios-checks.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const upload = !process.argv.includes('--no-upload')

const fail = (message) => {
  console.error(`\nrelease:ios refused: ${message}`)
  process.exit(1)
}

let apiBase
let version
try {
  apiBase = resolveApiBase(process.env.NUXT_PUBLIC_MONITOR_API_BASE)
  version = marketingVersion(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')))
} catch (error) {
  fail(error.message)
}

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
if (upload) {
  let originMain = null
  try {
    git('fetch', '--quiet', 'origin', 'main')
    originMain = git('rev-parse', 'origin/main')
  } catch {
    // Reported by gitProblems.
  }
  const problems = gitProblems({
    branch: git('branch', '--show-current'),
    // Untrimmed: each porcelain line starts with a status column that may be a space.
    porcelain: execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }),
    head: git('rev-parse', 'HEAD'),
    originMain
  })
  if (problems.length) {
    fail(`uploads come only from a clean main that matches origin/main:\n- ${problems.join('\n- ')}\n(Use --no-upload for a local build of anything else.)`)
  }
}

const teamId = process.env.RISELIGHT_TEAM_ID || '476L6PFM8R'
const now = new Date()
const pad = value => String(value).padStart(2, '0')
const buildNumber = process.env.RISELIGHT_BUILD_NUMBER ||
  `${pad(now.getUTCFullYear() % 100)}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}.${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
if (!/^\d+(\.\d+){0,2}$/.test(buildNumber)) {
  console.error(`RISELIGHT_BUILD_NUMBER must be one to three dot-separated integers, got "${buildNumber}"`)
  process.exit(1)
}

// Not ios/App/build: `cap sync` runs `xcodebuild clean`, which refuses to
// delete a build directory it didn't create, so the next release would fail.
const output = join(root, 'ios', 'App', 'output')
const archivePath = join(output, 'RiseLight.xcarchive')
const exportPath = join(output, 'export')
const exportOptions = join(output, 'ExportOptions.plist')

const run = (command, args, env = {}) => {
  console.log(`\n$ ${command} ${args.join(' ')}`)
  execFileSync(command, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })
}

console.log(`RiseLight iOS ${version} (${buildNumber}) -> ${upload ? 'App Store Connect' : exportPath} (API ${apiBase})`)

// Nothing ships that fails its tests. The DB-backed suite needs
// MONITOR_TEST_DATABASE_URL and skips without it; CI runs it on every PR.
run('npm', ['test'])
run('swift', ['test', '--package-path', 'ios/MonitorCore'])

run('npx', ['nuxt', 'generate'], { NUXT_PUBLIC_MONITOR_API_BASE: apiBase })
run('npx', ['cap', 'sync', 'ios'])

rmSync(archivePath, { recursive: true, force: true })
rmSync(exportPath, { recursive: true, force: true })
mkdirSync(output, { recursive: true })

run('xcodebuild', [
  '-workspace', 'ios/App/App.xcworkspace',
  '-scheme', 'App',
  '-configuration', 'Release',
  '-destination', 'generic/platform=iOS',
  '-archivePath', archivePath,
  '-allowProvisioningUpdates',
  `DEVELOPMENT_TEAM=${teamId}`,
  `MARKETING_VERSION=${version}`,
  `CURRENT_PROJECT_VERSION=${buildNumber}`,
  'archive'
])

// Automatic signing adds a new capability to the App ID on archive; check it
// really did before anything ships without it.
const archivedApp = join(archivePath, 'Products', 'Applications', 'App.app')
const missing = missingEntitlements(execFileSync('codesign', ['-d', '--entitlements', '-', '--xml', archivedApp], { encoding: 'utf8' }))
if (missing.length) fail(`the archive is not signed with ${missing.join(', ')}. Check the App ID's capabilities in the developer portal.`)

writeFileSync(exportOptions, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>${upload ? 'upload' : 'export'}</string>
  <key>teamID</key><string>${teamId}</string>
  <key>signingStyle</key><string>automatic</string>
  <key>uploadSymbols</key><true/>
  <key>manageAppVersionAndBuildNumber</key><${upload ? 'true' : 'false'}/>
  <key>testFlightInternalTestingOnly</key><false/>
</dict>
</plist>
`)

run('xcodebuild', [
  '-exportArchive',
  '-archivePath', archivePath,
  '-exportPath', exportPath,
  '-exportOptionsPlist', exportOptions,
  '-allowProvisioningUpdates'
])

console.log(upload
  ? `\nUploaded ${version}. Build number ${buildNumber} or higher (Xcode raises it past the latest upload); it appears in TestFlight after App Store Connect finishes processing (usually 5-15 minutes).`
  : `\nExported ${exportPath}`)

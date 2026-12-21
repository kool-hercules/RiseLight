// Builds a signed iOS archive and uploads it to App Store Connect (TestFlight).
//
//   npm run release:ios               # build, archive, upload
//   npm run release:ios -- --no-upload  # build and export an .ipa locally only
//
// Needs Xcode signed in to the Apple Developer team (Xcode > Settings >
// Accounts); signing and provisioning are automatic. Env overrides:
//   NUXT_PUBLIC_MONITOR_API_BASE  API origin baked into the app (default production)
//   RISELIGHT_TEAM_ID             Apple team ID (default: the project's team)
//   RISELIGHT_BUILD_NUMBER        starting CFBundleVersion (default: UTC YYMMDD.HHMMSS)
//
// Build numbers: App Store Connect is the authority. Uploads let Xcode manage
// the build number (manageAppVersionAndBuildNumber), which raises it above the
// latest build already uploaded, so two releases in the same second or a low
// override can never produce a duplicate or decreasing build.
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const upload = !process.argv.includes('--no-upload')
const apiBase = process.env.NUXT_PUBLIC_MONITOR_API_BASE || 'https://riselight.netlify.app'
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

console.log(`RiseLight iOS build ${buildNumber} -> ${upload ? 'App Store Connect' : exportPath} (API ${apiBase})`)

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
  `CURRENT_PROJECT_VERSION=${buildNumber}`,
  'archive'
])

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
  ? `\nUploaded. Build number ${buildNumber} or higher (Xcode raises it past the latest upload); it appears in TestFlight after App Store Connect finishes processing (usually 5-15 minutes).`
  : `\nExported ${exportPath}`)

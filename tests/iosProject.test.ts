import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import capacitorConfig from '../capacitor.config'

// Static checks on the iOS project for what App Store review and TestFlight
// processing reject, which no simulator build catches.

const root = join(__dirname, '..')
const read = (path: string): string => readFileSync(join(root, path), 'utf8')
const project = read('ios/App/App.xcodeproj/project.pbxproj')
const manifest = read('ios/App/App/PrivacyInfo.xcprivacy')

const swiftFiles = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? swiftFiles(join(dir, entry.name)) : entry.name.endsWith('.swift') ? [join(dir, entry.name)] : []
  )
// Everything compiled into the app binary that we write ourselves (MonitorCore
// links in statically). Not the tests.
const ourSwift = [...swiftFiles('ios/App/App'), ...swiftFiles('ios/MonitorCore/Sources')]
  .map(path => ({ path, source: read(path) }))

// Apple's required-reason APIs (https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api),
// by the category the manifest must declare.
const requiredReasonApis: Record<string, RegExp> = {
  NSPrivacyAccessedAPICategorySystemBootTime: /\bsystemUptime\b|\bmach_absolute_time\b/,
  NSPrivacyAccessedAPICategoryUserDefaults: /\bUserDefaults\b|\bNSUserDefaults\b/,
  NSPrivacyAccessedAPICategoryFileTimestamp: /\bcreationDate\b|\bmodificationDate\b|\bcontentModificationDate\b|\bfileModificationDate\b|\bgetattrlist\b|\bstat\(|\bfstat\(|\blstat\(/,
  NSPrivacyAccessedAPICategoryDiskSpace: /volumeAvailableCapacity|systemFreeSize|systemSize\b|\bstatfs\(|\bstatvfs\(/,
  NSPrivacyAccessedAPICategoryActiveKeyboards: /\bactiveInputModes\b/
}

const declaredCategories = [...manifest.matchAll(/<key>NSPrivacyAccessedAPIType<\/key>\s*<string>([^<]+)<\/string>/g)].map(match => match[1])

describe('iOS privacy manifest', () => {
  it('is bundled with the app', () => {
    const fileRef = project.match(/(\w{24}) \/\* PrivacyInfo\.xcprivacy \*\/ = \{isa = PBXFileReference/)
    expect(fileRef).toBeTruthy()
    const buildFile = project.match(/\w{24} \/\* PrivacyInfo\.xcprivacy in Resources \*\/ = \{isa = PBXBuildFile; fileRef = (\w{24})/)
    expect(buildFile?.[1]).toBe(fileRef?.[1])
    const resources = project.match(/\/\* Resources \*\/ = \{\s*isa = PBXResourcesBuildPhase;[\s\S]*?\);/)?.[0] ?? ''
    expect(resources).toContain('PrivacyInfo.xcprivacy in Resources')
  })

  it('declares every required-reason API our code uses, and nothing it does not', () => {
    const used = Object.entries(requiredReasonApis)
      .filter(([, pattern]) => ourSwift.some(({ source }) => pattern.test(source)))
      .map(([category]) => category)
    expect(used).toContain('NSPrivacyAccessedAPICategorySystemBootTime')
    expect(new Set(declaredCategories)).toEqual(new Set(used))
  })

  it('gives the elapsed-time reason for systemUptime', () => {
    expect(manifest).toMatch(/NSPrivacyAccessedAPICategorySystemBootTime<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>35F9\.1<\/string>/)
  })

  it('declares no tracking', () => {
    expect(manifest).toMatch(/<key>NSPrivacyTracking<\/key>\s*<false\/>/)
    expect(manifest).toMatch(/<key>NSPrivacyTrackingDomains<\/key>\s*<array\/>/)
    expect(manifest).not.toMatch(/<key>NSPrivacyCollectedDataTypeTracking<\/key>\s*<true\/>/)
  })

  it('declares the pairing data the monitor backend stores, for app functionality only', () => {
    const types = [...manifest.matchAll(/<key>NSPrivacyCollectedDataType<\/key>\s*<string>([^<]+)<\/string>/g)].map(match => match[1])
    expect(types.sort()).toEqual(['NSPrivacyCollectedDataTypeOtherUserContent', 'NSPrivacyCollectedDataTypeUserID'])
    const purposes = [...manifest.matchAll(/<string>(NSPrivacyCollectedDataTypePurpose\w+)<\/string>/g)].map(match => match[1])
    expect(new Set(purposes)).toEqual(new Set(['NSPrivacyCollectedDataTypePurposeAppFunctionality']))
  })
})

describe('the notification service', () => {
  // Waiting for it on the main thread froze the app at opening for a minute.
  it('is only ever called from its own queue', () => {
    const calls = ourSwift.flatMap(({ path, source }) => source.split('\n').filter(line => /UNUserNotificationCenter\.current\(\)|UNUserNotificationCenter \{ \.current\(\)/.test(line)).map(line => `${path}: ${line.trim()}`))
    expect(calls).toEqual(['ios/App/App/NurseryAudioController.swift: private nonisolated static var service: UNUserNotificationCenter { .current() }'])
    // Which is used by the queue's own work only.
    const uses = read('ios/App/App/NurseryAudioController.swift').split('\n').map(line => line.trim()).filter(line => /Self\.service|\(service\)/.test(line))
    expect(uses).toEqual([
      'outbox.send { work(service) }',
      'outbox.post(id) { Self.service.add(request) }',
      'Self.service.removePendingNotificationRequests(withIdentifiers: ids)',
      'Self.service.removeDeliveredNotifications(withIdentifiers: ids)',
      'Self.service.removeDeliveredNotifications(withIdentifiers: left)'
    ])
  })
})

describe('the web view', () => {
  // WebKit holds back Capacitor's first script until that check is done: minutes, on a new device.
  it('starts our own page without the check for fraudulent websites', () => {
    expect(read('ios/App/App/MainViewController.swift')).toContain('preferences.isFraudulentWebsiteWarningEnabled = false')
    expect(read('ios/App/App/Base.lproj/Main.storyboard')).toContain('customClass="MainViewController"')
  })
})

describe('push notifications', () => {
  it('get Apple’s answer passed on to the plugin, which waits for it', () => {
    const delegate = read('ios/App/App/AppDelegate.swift')
    expect(delegate).toMatch(/didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data\) \{\s*NotificationCenter\.default\.post\(name: \.capacitorDidRegisterForRemoteNotifications, object: deviceToken\)/)
    expect(delegate).toMatch(/didFailToRegisterForRemoteNotificationsWithError error: Error\) \{\s*NotificationCenter\.default\.post\(name: \.capacitorDidFailToRegisterForRemoteNotifications, object: error\)/)
  })

  it('are in the iPhone app only: Android gets every other plugin', () => {
    const { android } = capacitorConfig
    const plugins = Object.keys(JSON.parse(read('package.json')).dependencies)
      .filter(name => existsSync(join(root, 'node_modules', name, 'android/build.gradle')))
    expect(plugins).toContain('@capacitor/push-notifications')
    expect([...android!.includePlugins!].sort()).toEqual(plugins.filter(name => name !== '@capacitor/push-notifications').sort())
    expect(read('ios/App/Podfile')).toContain("pod 'CapacitorPushNotifications'")
  })
})

describe('iOS time-sensitive notifications', () => {
  it('has the entitlement, wired into both configurations', () => {
    expect(read('ios/App/App/App.entitlements')).toMatch(/<key>com\.apple\.developer\.usernotifications\.time-sensitive<\/key>\s*<true\/>/)
    expect(project.match(/CODE_SIGN_ENTITLEMENTS = App\/App\.entitlements;/g)).toHaveLength(2)
  })

  it('sends every monitor warning but lost sound as time-sensitive, and the chosen pause without sound', () => {
    const controller = read('ios/App/App/NurseryAudioController.swift')
    // One place builds notification content, and it sets the level.
    expect(controller.match(/UNMutableNotificationContent\(\)/g)).toHaveLength(1)
    expect(read('ios/App/App/RoomMonitor.swift')).not.toContain('UNMutableNotificationContent')
    expect(controller).toContain('level: UNNotificationInterruptionLevel = .timeSensitive,')
    expect(controller).toContain('content.interruptionLevel = level')
    // The whole call, up to the `)` that closes it on its own line.
    const call = (id: string) => controller.match(new RegExp(`postAlert\\(\\s*id: (?:notificationId\\()?Self\\.${id}[\\s\\S]*?\\n\\s*\\)`))?.[0]
    for (const id of ['dropNotificationId', 'pausedNotificationId', 'removedNotificationId', 'stoppedNotificationId']) {
      expect(call(id), id).toBeTruthy()
      expect(call(id), id).not.toContain('sound: false')
    }
    // Lost sound is a normal one: the phone's Silent and Focus settings decide.
    expect(call('dropNotificationId')).toContain('level: .active')
    for (const id of ['pausedNotificationId', 'removedNotificationId', 'stoppedNotificationId', 'suspendedNotificationId']) expect(call(id), id).not.toContain('level:')
    // Leaving with Background sound off was the parent's own choice.
    expect(call('suspendedNotificationId')).toContain('sound: false')
  })

  it('starts the ring in one place only, whatever becomes of the notifications', () => {
    const controller = read('ios/App/App/NurseryAudioController.swift')
    expect(controller.match(/alarmPlayer\?\.play\(\)/g)).toHaveLength(1)
    const ring = controller.match(/func updateRing\([\s\S]*?\n {4}\}\n/)?.[0]
    expect(ring).toContain('alarmPlayer?.play()')
    expect(ring).not.toMatch(/notif/i)
  })
})

describe('hold to talk', () => {
  const controller = read('ios/App/App/NurseryAudioController.swift')
  const body = (start: string): string => {
    const from = controller.indexOf(start)
    expect(from, start).toBeGreaterThan(-1)
    return controller.slice(from, controller.indexOf('\n    }\n', from))
  }

  it('turns the page’s microphone off wherever the page may no longer do it', () => {
    for (const start of ['    func start(_ account', '    func startAlongside(_ account', '    private func teardown(']) expect(body(start), start).toMatch(/\bcutTalk\(\)/)
    // Before the sound is given up: after that nothing here runs any more.
    expect(body('    private func observeSystem()')).toMatch(/didEnterBackgroundNotification[\s\S]{0,250}self\.cutTalk\(\)\s+self\.perform\(self\.policy\.didEnterBackground\(\)\)/)
    expect(body('    private func cutTalk()')).toContain('perform(talk.cut(')
    expect(body('    private func perform(_ actions: [TalkTurn.Action])')).toContain('case .microphoneOff: onTalkCut?()')
    expect(read('ios/App/App/MonitorAudioPlugin.swift')).toMatch(/onTalkCut = .*setMicrophoneCaptureState\(\.none\)/)
  })

  it('takes the sound of every room back by itself, whatever iOS says', () => {
    expect(body('    private func onTick()')).toContain('perform(talk.look(')
    const interrupted = body('    private func interruptionBegan()')
    expect(interrupted).toContain('if talk.isAround(now: now) { interruption.foundHeld(now: now) }')
    expect(interrupted).toContain('perform(talk.soundTaken(')
    expect(body('    private func takeSoundBack()')).toContain('activatePlaybackSession()')
  })
})

describe('a loud room', () => {
  const controller = read('ios/App/App/NurseryAudioController.swift')
  const body = (name: string): string => controller.match(new RegExp(`func ${name}\\([\\s\\S]*?\\n {4}\\}\\n`))?.[0] ?? ''

  it('is told with a normal notification of its own, through a queue of its own', () => {
    const tell = body('tellOfLoud')
    expect(tell).toContain('level: .active')
    expect(tell).toContain('through: Self.loudOutbox')
    expect(tell).toContain('thread: Self.loudNotificationId')
    // Only while the app isn't open, and never on a nursery.
    expect(tell).toContain('guard tellsOfLoud, !isShown else { return }')
    expect(controller).toContain('var isShown: Bool { UIApplication.shared.applicationState != .background }')
    expect(controller).toContain('var tellsOfLoud: Bool { wantsLoudAlerts && !ring.isNursery && !isCapturing }')
    expect(controller.match(/loudOutbox/g)).toHaveLength(3)
  })

  it('is off until a parent turned it on', () => {
    // UserDefaults says false for what was never stored. Only the switch stores it.
    expect(controller).toContain('    private var wantsLoudAlerts = UserDefaults.standard.bool(forKey: NurseryAudioController.loudKey)\n')
    expect(controller.match(/wantsLoudAlerts = /g)).toHaveLength(2)
    expect(body('setLoudAlerts')).toContain('wantsLoudAlerts = enabled')
    expect(controller.match(/loudKey/g)).toHaveLength(3)
    for (const file of ['AppDelegate', 'SceneDelegate', 'NurseryAudioController', 'MonitorAudioPlugin']) expect(read(`ios/App/App/${file}.swift`)).not.toMatch(/register\(defaults/)
  })

  it('knows of a lost room, a call and the open app (what follows from them: LoudWatchTests)', () => {
    const look = read('ios/App/App/RoomMonitor.swift').match(/ {4}private func lookForLoud\(\) \{[\s\S]*?\n {4}\}\n/)?.[0] ?? ''
    expect(look).toContain('LoudWatch.Room(isPresent: status.nurseryPresent, isLost: status.alerting, isInCall: host.isInterrupted, isShown: host.isShown, isCovered: cover.isCovered)')
    expect(look).toContain('loud?.look(meter.takeMoments(), in: room,')
  })

  it('leaves the hidden test of Apple’s detector no way to fill the memory', () => {
    const test = read('ios/App/App/AppleDetectorTest.swift')
    expect(test).toContain('let takes = !isFinished && waiting < Self.mostWaiting')
    expect(test).toContain('guard takes else { return }')
    expect(body('onTick')).toContain('detectorTest.finish()')
  })

  it('never comes before a lost one, nor starts a ring', () => {
    const lost = body('startAlarm')
    expect(lost.indexOf('takeDownLoud')).toBeGreaterThan(lost.indexOf('updateRing()'))
    expect(lost.indexOf('updateRing()')).toBeGreaterThan(lost.indexOf('postAlert('))
    expect(body('updateRing')).not.toMatch(/loud/i)
    expect(body('tellOfLoud')).not.toMatch(/alarmPlayer|updateRing/)
    const look = read('ios/App/App/RoomMonitor.swift').match(/ {4}func look\(\) \{[\s\S]*?\n {4}\}\n/)?.[0] ?? ''
    expect(look.indexOf('lookForLoud()')).toBeGreaterThan(look.indexOf('evaluate()'))
  })
})

describe('iOS invitation links', () => {
  it('claims the site’s links, and the site names this app for /join only', () => {
    expect(read('ios/App/App/App.entitlements')).toMatch(/<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>\s*<string>applinks:riselight\.netlify\.app<\/string>\s*<\/array>/)
    const [details, ...others] = JSON.parse(read('public/.well-known/apple-app-site-association')).applinks.details
    expect(others).toEqual([])
    const team = project.match(/DEVELOPMENT_TEAM = (\w+);/)?.[1]
    const bundle = project.match(/PRODUCT_BUNDLE_IDENTIFIER = (com\.riselight\.app);/)?.[1]
    expect(details.appIDs).toEqual([`${team}.${bundle}`])
    expect(details.components.map((component: Record<string, string>) => component['/'])).toEqual(['/join', '/join/*'])
  })

  it('has the plugins that open and share them', () => {
    expect(read('ios/App/Podfile')).toContain("pod 'CapacitorApp'")
    expect(read('ios/App/Podfile')).toContain("pod 'CapacitorShare'")
  })
})

describe('iOS drop alarm for a room the parent chose', () => {
  const controller = read('ios/App/App/NurseryAudioController.swift')
  const part = (from: string, to: string): string => {
    const start = controller.indexOf(from)
    expect(start, from).toBeGreaterThan(-1)
    return controller.slice(start, controller.indexOf(to, start))
  }
  const start = part('func start(_ account', 'func startAlongside(')
  const alongside = part('func startAlongside(', 'private func begin(')

  it('is armed by the room itself, not by what was playing before it', () => {
    expect(part('func armIfKnown(', 'private func alongside(')).toMatch(/knownRooms\?\.armsFromStart\(room\.nurseryId\) == true else \{ return \}[\s\S]*room\.arm\(\)/)
    // Once the rooms this phone knows are loaded, and before it connects.
    for (const way of [start, alongside]) {
      expect(way.indexOf('begin(account)')).toBeGreaterThan(-1)
      expect(way.indexOf('armIfKnown(room)')).toBeGreaterThan(way.indexOf('begin(account)'))
      expect(way.indexOf('room.connect()')).toBeGreaterThan(way.indexOf('armIfKnown(room)'))
    }
  })

  it('is armed without a break in sound when the home nursery playing is the one chosen', () => {
    expect(start).toMatch(/nurseryId == current\.status\.nurseryId \{\s*remember\(nurseryId\)\s*current\.arm\(\)/)
  })
})

describe('iOS native media token request', () => {
  it('sends the same client tag as the web API client, so it is not counted as a legacy client', async () => {
    const { CLIENT_API_LEVEL } = await import('../utils/monitorApi')
    const controller = read('ios/App/App/RoomMonitor.swift')
    expect(controller).toContain(`request.setValue("riselight-ios; api=${CLIENT_API_LEVEL}", forHTTPHeaderField: "x-riselight-client")`)
  })
})

describe('sound straight from the iPad over the home Wi-Fi', () => {
  it('uses the very WebRTC that LiveKit brings along, not a second one', () => {
    const resolved = JSON.parse(read('ios/App/App.xcworkspace/xcshareddata/swiftpm/Package.resolved')) as { pins: { identity: string; state: { version: string } }[] }
    const pinned = resolved.pins.filter(({ identity }) => /webrtc/i.test(identity))
    expect(pinned.map(({ identity }) => identity)).toEqual(['webrtc-xcframework'])
    // LiveKit's own requirement: an update of LiveKit has to bring this one along.
    expect(project).toMatch(new RegExp(`webrtc-xcframework\\.git";\\s*requirement = \\{\\s*kind = exactVersion;\\s*version = ${pinned[0]!.state.version.replaceAll('.', '\\.')};`))
    expect(ourSwift.filter(({ source }) => /^import WebRTC$/m.test(source))).toEqual([])
  })

  it('says why iOS asks about the local network', () => {
    expect(read('ios/App/App/Info.plist')).toMatch(/<key>NSLocalNetworkUsageDescription<\/key>\s*<string>[^<]{40,}<\/string>/)
  })

  it('knows an iPad that can do it by the same line as the web', async () => {
    const { sayApart } = await import('../utils/direct/messages')
    expect(read('ios/MonitorCore/Sources/MonitorCore/DirectMessages.swift')).toContain(`"${sayApart('').trim()}"`)
  })
})

// Only the real app against a LiveKit server shows that it works (ios/alarm-check
// quick-reconnect), which CI doesn't run.
describe('the app\'s sound connection to LiveKit', () => {
  const source = read('ios/App/App/RoomSoundSource.swift').replace(/^\s*\/\/.*$/gm, '')
  const body = (name: string): string => source.match(new RegExp(`\\n    (?:private )?func ${name}\\([^\\n]*\\{\\n[\\s\\S]*?\\n    \\}\\n`))?.[0] ?? ''

  it('refuses the picture once it has joined, and again whenever something changes', () => {
    expect(body('refusePictures')).toMatch(/where publication\.kind != \.audio \{\s*Task \{ try\? await publication\.set\(subscribed: false\) \}/)
    expect(body('join')).toMatch(/await room\.connect\([\s\S]*autoSubscribe: false[\s\S]*\)\s+refusePictures\(\)\s+\}\n$/)
    expect(body('report')).toMatch(/\n        refusePictures\(\)\s+onEvent\?\(event\)\s+\}\n$/)
  })
})

describe('the sound of other apps on the same iPhone', () => {
  it('is not taken by opening the app, only by what plays or listens in it', () => {
    const launch = read('ios/App/App/AppDelegate.swift')
    expect(launch).toContain('AudioSessionMode.prepare(.light)')
    expect(launch).not.toMatch(/AudioSessionMode\.apply|setActive\(true/)
    // A media-services reset leaves a session alone that was never taken.
    expect(read('ios/App/App/AudioSessionMode.swift')).toContain('static var isDeactivated = true')
    expect(read('ios/App/App/MonitorAudioPlugin.swift')).toContain('if mode == .nursery { AudioSessionMode.apply(mode) } else { AudioSessionMode.prepare(mode) }')
  })

  it('is given back after a nursery, and never while a light sound, the chime or the sample plays', () => {
    const plugin = read('ios/App/App/MonitorAudioPlugin.swift')
    const controller = read('ios/App/App/NurseryAudioController.swift')
    expect(plugin).toMatch(/AudioSessionMode\.prepare\(mode\) \}[^}]*sharedController\(\)\.giveSessionBack\(\)/)
    expect(plugin).toContain('CAPPluginMethod(name: "setLightSound"')
    // Looked at right before each try, not only when the release began.
    const release = controller.slice(controller.indexOf('func deactivateSession'))
    expect(release).toMatch(/for attempt in [^{]*\{\s*guard [^{]*!isCapturing[^{]*!lightSoundPlays[^{]*samplePlayer\?\.isPlaying != true else \{ return \}\s*if AudioSessionMode\.deactivate\(\)/)
    expect(controller).toMatch(/let ended = lightSoundPlays && !playing\s+lightSoundPlays = playing[^}]*if ended \{ giveSessionBack\(\) \}/)
  })
})

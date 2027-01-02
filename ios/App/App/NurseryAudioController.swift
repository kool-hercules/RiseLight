import AVFoundation
import Foundation
import LiveKit
import MonitorCore
import Network
import os
import UIKit
@preconcurrency import UserNotifications

/// Whether iOS shows the parent RiseLight's notifications.
enum NotificationAnswer: String {
    case allowed, unanswered, off
}

/// Plays the nursery's audio on the parent iPhone, locked or not.
///
/// The web view is frozen in the background, so everything that must keep
/// working overnight lives in native code. Each room is on its own in a
/// `RoomMonitor`: joining it audio-only, reconnecting, the proof that its sound
/// arrives and its drop alarm. This keeps what they share: the audio session
/// (mixable, so other apps' media plays alongside the nursery), recovering from
/// interruptions and route changes, the alarm's sound, the notifications and
/// the Background sound setting, which when off suspends everything while the
/// app is in the background.
@MainActor
final class NurseryAudioController: NSObject {
    private static let dropNotificationId = "riselight-monitor-drop"
    private static let loudNotificationId = "riselight-monitor-loud"
    private static let pausedNotificationId = "riselight-monitor-paused"
    /// The Background sound setting suspended monitoring.
    private static let suspendedNotificationId = "riselight-monitor-suspended"
    /// The server refused this device: monitoring stopped for good.
    private static let removedNotificationId = "riselight-monitor-removed"
    /// The room was removed from the family: monitoring stopped until the
    /// parent chooses another.
    private static let nurseryRemovedNotificationId = "riselight-monitor-nursery-removed"
    private static let outOfReachNotificationId = "riselight-monitor-out-of-reach"
    /// The dead man's switch (StopWatchdog): fires only if the app dies.
    private nonisolated static let stoppedNotificationId = "riselight-monitor-stopped"

    private static let knownRoomsKey = "riselight-monitor-known-rooms"
    private static let directKey = "riselight-monitor-direct"
    private static let ringKey = "riselight-monitor-lost-sound-ring"
    private static let loudKey = "riselight-monitor-loud-alerts"

    /// Every change, for one room at a time.
    var onStatus: ((RoomStatus) -> Void)?
    /// The rooms being monitored: one, or several started alongside each other.
    private var rooms: [RoomMonitor] = []
    /// The status while no room is the only one.
    private var idle = RoomStatus()
    /// The last one passed on that wasn't about a room alongside another.
    private var reported = RoomStatus()
    /// Of the only room.
    var status: RoomStatus { rooms.first { !$0.isAlongside }?.status ?? idle }

    var isActive: Bool { account != nil }

    /// Nil when nothing is monitored.
    private var account: MonitorAccount?
    /// Devices the server refused (401/403) while this app has been running.
    /// They never start again; a new pairing brings a new device ID.
    private var refusedDeviceIds: Set<String> = []
    /// Watches the real AVAudioEngine that plays every room.
    private let playout = PlayoutProbe()
    private var boosts = RoomBoosts()
    /// Bumped whenever the audio session is taken or given back, so a stale
    /// release cannot win.
    private var generation = 0
    /// Rooms that alarm from the start, across launches.
    private var knownRooms: KnownRooms?
    private var tick: Timer?
    /// Rejoins (which restart a stopped playout engine) with their own backoff.
    private var playoutRestarts = PlayoutRestartPolicy()
    /// Whether this app may stream straight from the iPad, and what each room
    /// keeps for that. Nil while our server hasn't said so: LiveKit alone.
    private var directMemory: DirectMemory?
    private var directRooms: [String: DirectRoom] = [:]
    /// The engine for that sound is another one than LiveKit's. While it is
    /// stopped the sound comes through LiveKit.
    private var directRestarts = PlayoutRestartPolicy(grace: 2)
    /// Until then, sound that isn't decoded says nothing about the connection.
    private var decodingExpectedFrom = -TimeInterval.infinity
    private let localNetwork = LocalNetworkCheck()
    private var isLocalNetworkBlocked = false
    private var localNetworkQuestion: Task<Void, Never>?
    private static let localNetworkAnswerSeconds = 4
    private var watchdog = StopWatchdog()
    /// A phone call or Siri holding the audio session.
    private var interruption = InterruptionTracker()
    /// The room the parent talks to just now, from the page.
    private var talk = TalkTurn()
    /// It ended here, not on the page: the page's microphone has to go off too.
    var onTalkCut: (() -> Void)?
    private var observers: [NSObjectProtocol] = []
    private let path = NWPathMonitor()
    private(set) var isNetworkAvailable = true
    private(set) var networkGoneSince: Date?
    /// Its interfaces and routers, which tell one network from another.
    private var network: [String]?
    private var alarmPlayer: AVAudioPlayer?
    /// The parent's choice for this device, and whether it is a nursery.
    private var ring = LostSoundRing(stored: UserDefaults.standard.data(forKey: NurseryAudioController.ringKey))
    /// "Tell me when a room gets loud": off until the parent turns it on here.
    private var wantsLoudAlerts = UserDefaults.standard.bool(forKey: NurseryAudioController.loudKey)
    /// Never on a nursery.
    private var tellsOfLoud: Bool { wantsLoudAlerts && !ring.isNursery && !isCapturing }
    /// The nursery's own screen is open.
    private var isCapturing = false
    private var samplePlayer: AVAudioPlayer?
    private var detectorTest: AppleDetectorTest?
    /// The alarm is meant to sound now.
    private var isRinging = false
    /// Whether warnings can reach the parent; nil until iOS has answered.
    private var notifications: NotificationAnswer?
    private var silencePlayer: AVAudioPlayer?
    /// Decides when the Background sound setting suspends and resumes playback.
    private var policy = BackgroundPolicy()
    /// Playing, not suspended for the background.
    var isRunning: Bool { account != nil && !policy.isSuspended }

    override init() {
        super.init()
        path.pathUpdateHandler = { [weak self] update in
            let available = update.status == .satisfied
            let network = update.availableInterfaces.map(\.name) + update.gateways.map { "\($0)" }
            Task { @MainActor in self?.networkChanged(available: available, network: network) }
        }
        path.start(queue: .global(qos: .utility))
        localNetwork.onAnswer = { [weak self] in self?.localNetworkAnswered(isBlocked: $0) }
    }

    /// A family without LiveKit has nothing else, so it isn't told of this, nor that the
    /// iPad can't be reached, while iOS's question is still on the screen.
    private func localNetworkAnswered(isBlocked: Bool) {
        guard isBlocked, directMemory?.isHomeOnly == true, !isLocalNetworkBlocked else {
            localNetworkQuestion?.cancel()
            localNetworkQuestion = nil
            return localNetworkIs(blocked: isBlocked)
        }
        guard localNetworkQuestion == nil else { return }
        rooms.forEach { $0.localNetworkIs(.asking) }
        localNetworkQuestion = Task { [weak self] in
            // The app is inactive for as long as iOS asks. An answer that lets it in comes by
            // itself, but can take a few seconds after the parent's tap.
            var left = Self.localNetworkAnswerSeconds
            while left > 0 {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled else { return }
                left = UIApplication.shared.applicationState == .inactive ? Self.localNetworkAnswerSeconds : left - 1
            }
            guard let self else { return }
            self.localNetworkQuestion = nil
            self.localNetworkIs(blocked: true)
        }
    }

    private func localNetworkIs(blocked: Bool) {
        isLocalNetworkBlocked = blocked
        rooms.forEach {
            $0.setLocalNetworkBlocked(blocked)
            $0.localNetworkIs(blocked ? .denied : .allowed)
        }
    }

    /// Its notifications make no sound.
    private static let isPad = UIDevice.current.model.hasPrefix("iPad")

    // MARK: - Notifications

    /// The only way to the notification service, for the whole app: some of its
    /// calls wait for an answer, which can take over a minute, and one on the
    /// main thread froze the app at opening.
    private nonisolated static let outbox = Outbox(label: "com.riselight.app.notifications")

    /// Of its own, so that nothing about a loud room can hold up a warning of lost sound.
    private nonisolated static let loudOutbox = Outbox(label: "com.riselight.app.loud")

    nonisolated static func notifications(_ work: @escaping @Sendable (UNUserNotificationCenter) -> Void) {
        outbox.send { work(service) }
    }

    /// Only for work in the outbox.
    private nonisolated static var service: UNUserNotificationCenter { .current() }

    // MARK: - Commands

    /// The only room from here on: whatever else was playing stops. Naming a
    /// room means the parent chose it, so the drop alarm is armed from the start.
    func start(_ account: MonitorAccount, nurseryId: String? = nil, nurseryName: String? = nil, muted: Bool? = nil) -> RoomStatus {
        // Also a page that was reloaded under the parent's finger.
        cutTalk()
        let current = rooms.first { !$0.isAlongside }
        if let current, account == self.account {
            if current.nurseryId == nurseryId {
                if let muted { current.setMuted(muted) }
                return current.status
            }
            // The home nursery was playing without being named, and the parent has
            // now chosen it: keep playing, but from here on its silence must alarm.
            if let nurseryId, current.nurseryId == nil, nurseryId == current.status.nurseryId {
                remember(nurseryId)
                current.arm()
                if let muted { current.setMuted(muted) }
                return current.status
            }
        }
        let switchingRooms = current != nil && self.account?.deviceId == account.deviceId && current?.nurseryId != nurseryId
        let previous = status
        guard !refusedDeviceIds.contains(account.deviceId) else {
            teardown()
            setIdle(RoomStatus(muted: previous.muted, refusedDeviceId: account.deviceId, notificationsAllowed: previous.notificationsAllowed))
            return idle
        }
        teardown(restoreSession: false)
        let room = RoomMonitor(
            account: account, nurseryId: nurseryId, name: nurseryName, isAlongside: false,
            status: RoomStatus(state: .connecting, muted: muted ?? previous.muted, notificationsAllowed: previous.notificationsAllowed),
            host: self
        )
        rooms = [room]
        applyBoosts()
        report(room.status)
        let startAction = begin(account)
        // The parent chose this room (whether or not anything was playing: after
        // a removal nothing is), or has heard it before (this may be a
        // relaunch): if no sound ever comes from it, that must alarm, not wait
        // quietly as on a first start.
        if switchingRooms { remember(nurseryId) }
        armIfKnown(room)
        room.setLocalNetworkBlocked(isLocalNetworkBlocked)
        room.setLoudAlerts(tellsOfLoud)
        room.connect()
        // Started already in the background with Background sound off: no
        // background transition is coming, so suspend now (resumes on return).
        perform(startAction)
        return room.status
    }

    /// Adds a room next to the others started this way, which play on. The
    /// parent chose it, so its silence alarms from the start.
    func startAlongside(_ account: MonitorAccount, nurseryId: String, nurseryName: String?, muted: Bool) -> RoomStatus {
        // Also a page that was reloaded under the parent's finger.
        cutTalk()
        let allowed = rooms.first?.status.notificationsAllowed ?? idle.notificationsAllowed
        guard !refusedDeviceIds.contains(account.deviceId) else {
            return RoomStatus(muted: muted, refusedDeviceId: account.deviceId, notificationsAllowed: allowed, nurseryId: nurseryId, nurseryName: nurseryName, sound: .init())
        }
        if account != self.account || rooms.contains(where: { !$0.isAlongside }) {
            teardown(restoreSession: false)
        }
        if let running = alongside(nurseryId) {
            running.setMuted(muted)
            if let nurseryName { running.rename(nurseryName) }
            return running.status
        }
        let room = RoomMonitor(
            account: account, nurseryId: nurseryId, name: nurseryName, isAlongside: true,
            status: RoomStatus(
                state: policy.isSuspended ? .paused : .connecting, muted: muted, notificationsAllowed: allowed,
                nurseryId: nurseryId, nurseryName: nurseryName, sound: .init()
            ),
            host: self
        )
        rooms.append(room)
        applyBoosts()
        // Its warnings from an earlier run no longer apply.
        removeNotifications([Self.dropNotificationId, Self.nurseryRemovedNotificationId, Self.outOfReachNotificationId].map { notificationId($0, for: room) })
        var startAction: BackgroundPolicy.Action?
        if rooms.count == 1 { startAction = begin(account) }
        armIfKnown(room)
        room.setLocalNetworkBlocked(isLocalNetworkBlocked)
        room.setLoudAlerts(tellsOfLoud)
        renameWatchdog()
        // Suspended: `resume` connects it with the others.
        if isRunning { room.connect() }
        perform(startAction)
        return room.status
    }

    /// What starting the first room takes, for all of them.
    private func begin(_ account: MonitorAccount) -> BackgroundPolicy.Action? {
        self.account = account
        // The nursery's screen isn't open where someone listens. A page that was
        // reloaded there never said that it closed.
        isCapturing = false
        generation += 1
        let action = policy.started(inBackground: UIApplication.shared.applicationState == .background)
        knownRooms = KnownRooms(stored: UserDefaults.standard.data(forKey: Self.knownRoomsKey), deviceId: account.deviceId)
        directMemory = DirectMemory(stored: UserDefaults.standard.data(forKey: Self.directKey), deviceId: account.deviceId)
        directRestarts.reset()
        playoutRestarts.reset()
        // A warning from an earlier run (the app was killed, or this device was
        // removed and re-paired) no longer applies.
        removeNotifications([Self.stoppedNotificationId, Self.removedNotificationId, Self.nurseryRemovedNotificationId, Self.outOfReachNotificationId])

        // We own the session: LiveKit's automatic handling would deactivate it
        // whenever the room drops, which suspends the app before the alarm.
        AudioManager.shared.audioSession.isAutomaticConfigurationEnabled = false
        AudioManager.shared.set(engineObservers: [playout, AudioManager.shared.audioSession, AudioManager.shared.mixer])
        activatePlaybackSession()
        startSilence()
        observeSystem()
        requestNotificationPermission()
        refreshNotificationPermission()
        startTicking()
        return action
    }

    private func startTicking() {
        tick = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.onTick() }
        }
    }

    private func armIfKnown(_ room: RoomMonitor) {
        guard knownRooms?.armsFromStart(room.nurseryId) == true else { return }
        UserDefaults.standard.set(knownRooms?.data, forKey: Self.knownRoomsKey)
        room.arm()
    }

    private func alongside(_ nurseryId: String) -> RoomMonitor? {
        rooms.first { $0.isAlongside && $0.nurseryId == nurseryId }
    }

    /// The server has let this device in again since it was refused.
    func readmit(_ deviceId: String) { refusedDeviceIds.remove(deviceId) }

    /// Everything, and what was said of it: the next link starts with none of it.
    func stop() {
        let last = status
        teardown()
        setIdle(RoomStatus(muted: last.muted, notificationsAllowed: last.notificationsAllowed))
    }

    /// One room that was started alongside; the others play on.
    func stopAlongside(_ nurseryId: String) {
        guard let room = alongside(nurseryId) else { return }
        end(room)
    }

    private func end(_ room: RoomMonitor, reports: Bool = true) {
        guard rooms.contains(where: { $0 === room }) else { return }
        if rooms.count == 1 {
            teardown(reports: reports)
            return
        }
        rooms.removeAll { $0 === room }
        room.end()?.leave()
        applyBoosts()
        stopAlarm(for: room)
        takeDownLoud([room])
        renameWatchdog()
        if reports { reportStopped(room) }
    }

    /// Nobody listens to this room any more, whoever asked for that: the app
    /// must not go on showing it as heard.
    private func reportStopped(_ room: RoomMonitor) {
        guard room.isAlongside else { return }
        onStatus?(RoomStatus(
            muted: room.status.muted, notificationsAllowed: room.status.notificationsAllowed,
            nurseryId: room.nurseryId, nurseryName: room.name, sound: .init()
        ))
    }

    /// The app has reason to think the room was removed: leave it and ask the
    /// server. While suspended, `resume` asks anyway. Nil: every room.
    func recheck(_ nurseryId: String? = nil) {
        guard isRunning else { return }
        for room in rooms where nurseryId.map(room.isRoom) ?? true { room.connect() }
    }

    /// A rename, or a second nursery joining the family, while running.
    func setNurseryName(_ name: String?, for nurseryId: String) {
        rooms.first { $0.isRoom(nurseryId) }?.rename(name)
    }

    /// Nil: every room. It only changes what is heard, never what is checked.
    func setMuted(_ muted: Bool, for nurseryId: String? = nil) {
        if rooms.isEmpty, nurseryId == nil {
            var next = idle
            next.muted = muted
            setIdle(next)
        }
        for room in rooms where nurseryId.map(room.isRoom) ?? true { room.setMuted(muted) }
    }

    /// The parent holds the talk button for this room, or let go. The page records,
    /// in WebKit's own audio session: the one here stays as it is, so the other
    /// rooms play on.
    func setTalking(_ talking: Bool, to nurseryId: String?) {
        let now = ProcessInfo.processInfo.systemUptime
        guard talking, let nurseryId else { return perform(talk.end(now: now)) }
        perform(talk.begin(nurseryId, canTalk: isRunning && !interruption.isInterrupted, now: now))
    }

    private func perform(_ actions: [TalkTurn.Action]) {
        for action in actions {
            switch action {
            case let .hush(nurseryId): rooms.forEach { $0.isHushed = $0.isRoom(nurseryId) }
            case .unhush: rooms.forEach { $0.isHushed = false }
            case .microphoneOff: onTalkCut?()
            case .takeSoundBack: takeSoundBack()
            case .warn:
                // No room counts as heard from here on, and it is tried every five seconds.
                guard isRunning, interruption.foundHeld(now: ProcessInfo.processInfo.systemUptime) else { continue }
                warnInterrupted()
            }
        }
    }

    /// The page's microphone may have taken the sound of every room, said or not.
    private func takeSoundBack() {
        guard isRunning else { return }
        if interruption.isInterrupted { return resumeAfterInterruption() }
        guard activatePlaybackSession() else { return }
        startSilence()
        // In case the recording stopped WebRTC's engine.
        playoutRestarts.allowRestartAfterRouteChange()
        directRestarts.allowRestartAfterRouteChange()
        expectDecoding(after: 3)
    }

    /// The app is left, a call comes, or the page has forgotten it.
    private func cutTalk() {
        perform(talk.cut(now: ProcessInfo.processInfo.systemUptime))
    }

    /// How loud a room is just now (`RoomMonitor.level`). Nil ID: the only room.
    func level(of nurseryId: String?) -> Double? {
        guard isRunning else { return nil }
        return rooms.first { room in nurseryId.map(room.isRoom) ?? !room.isAlongside }?.level
    }

    /// Listening boost, a linear gain from 1 (as sent) to 10 (+20 dB),
    /// backed off automatically in each room while a loud sound would clip.
    /// Nil ID: every room without one of its own.
    func setBoost(_ gain: Double, for nurseryId: String?) {
        boosts.set(gain, for: nurseryId)
        applyBoosts()
    }

    /// Also when a room turns out to be another one, or moves to another engine.
    /// A room for which nothing changes isn't touched.
    private func applyBoosts() {
        let ceiling = RoomBoosts.ceiling(engines: Set(rooms.map(\.status.isDirect)).count)
        for room in rooms { room.setBoost(boosts.gain(for: room.status.nurseryId ?? room.nurseryId), ceiling: ceiling) }
    }

    /// The parent's choice on this device. Kept, so it needs no web view.
    func setLostSoundRing(enabled: Bool, nursery: Bool) {
        ring.isEnabled = enabled
        ring.isNursery = nursery
        UserDefaults.standard.set(ring.data, forKey: Self.ringKey)
        if !enabled || nursery { samplePlayer?.stop() }
        updateRing()
        updateLoudAlerts()
        reportAll()
    }

    /// The parent's choice on this device, for every room. Kept, like the ring.
    func setLoudAlerts(_ enabled: Bool) {
        wantsLoudAlerts = enabled
        UserDefaults.standard.set(enabled, forKey: Self.loudKey)
        updateLoudAlerts()
        reportAll()
    }

    private func updateLoudAlerts() {
        rooms.forEach { $0.setLoudAlerts(tellsOfLoud) }
        if !tellsOfLoud { takeDownLoud(rooms) }
    }

    /// The alarm's beeps once, over the room's sound, for the parent who just
    /// turned the ring on. False if none came: never on a nursery, or once it is off again.
    func playRingSample() -> Bool {
        guard ring.rings(isCapturing: isCapturing), !interruption.isInterrupted else { return false }
        if isRinging { return true }
        // While listening the session is the monitor's already, and mixes.
        if account == nil { AudioSessionMode.apply(.light) }
        samplePlayer = try? AVAudioPlayer(data: ToneClip.alarm())
        guard let player = samplePlayer, player.play() else { return false }
        if account == nil { giveBackSession(after: player) }
        return true
    }

    /// The sample took the session from other apps: give it back once it is over.
    private func giveBackSession(after player: AVAudioPlayer) {
        let taken = generation
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64((player.duration + 0.3) * 1_000_000_000))
            guard let self, self.generation == taken, self.account == nil, !self.isCapturing, !self.lightSoundPlays, self.samplePlayer === player else { return }
            player.stop()
            AudioSessionMode.deactivate()
        }
    }

    /// A light sound or the chime plays from the web view, in this same session.
    private var lightSoundPlays = false

    func setLightSound(_ playing: Bool) {
        // Every page says so as it loads, for a sound that ended with the page before it.
        let ended = lightSoundPlays && !playing
        lightSoundPlays = playing
        // What waited for it to end.
        if ended { giveSessionBack() }
    }

    /// Nothing here may need the audio session any more: give it back, unless
    /// something does after all, or it was never taken.
    func giveSessionBack() {
        guard account == nil, !isCapturing, !lightSoundPlays, !AudioSessionMode.isDeactivated else { return }
        releaseSession(leaving: [], then: .light)
    }

    func setCapturing(_ capturing: Bool) {
        isCapturing = capturing
        if capturing { samplePlayer?.stop() }
        updateRing()
        updateLoudAlerts()
    }

    /// With what is the same for every room.
    func dictionary(for status: RoomStatus) -> [String: Any] {
        var values = status.dictionary
        values["lostSoundRing"] = ring.isEnabled
        values["loudAlerts"] = wantsLoudAlerts
        values["silentNotifications"] = Self.isPad
        values["notifications"] = notifications?.rawValue
        return values
    }

    /// Something changed that every room's status says.
    private func reportAll() {
        if rooms.isEmpty { onStatus?(idle) } else { rooms.forEach { onStatus?($0.status) } }
    }

    private func setIdle(_ status: RoomStatus) {
        idle = status
        report(status)
    }

    private func report(_ status: RoomStatus) {
        guard status != reported else { return }
        reported = status
        onStatus?(status)
    }

    /// Background sound: on keeps playing in the background (and locked); off
    /// plays only while the app is open.
    func setBackgroundAudio(_ enabled: Bool) {
        perform(policy.setBackgroundSound(enabled))
    }

    private func perform(_ action: BackgroundPolicy.Action?) {
        switch action {
        case .suspend: suspend()
        case .resume: resume()
        case nil: break
        }
    }

    /// Leaves every room and gives the audio session back, keeping what
    /// `resume` needs to pick up where it left off.
    private func suspend() {
        guard account != nil else { return }
        generation += 1
        tick?.invalidate()
        tick = nil
        let old = rooms.compactMap { $0.suspend() }
        rooms.forEach(stopAlarm)
        takeDownLoud(rooms)
        silencePlayer?.stop()
        interruption.ended()
        clearPausedNotification()
        disarmWatchdog()
        // Leaving the app on purpose, but the parent may be locking the phone
        // for the night: say plainly that it is not listening.
        // The parent left on purpose, so no sound; still time-sensitive, so a
        // Sleep Focus doesn't hide that the nursery is unmonitored tonight.
        postAlert(
            id: Self.suspendedNotificationId,
            text: .suspended(room: roomNames),
            sound: false
        )
        releaseSession(leaving: old, then: nil)
    }

    /// Leaves the rooms, then gives the audio session back (other apps' audio
    /// resumes) and optionally switches to `mode`'s category without
    /// activating it. iOS refuses to deactivate while WebRTC's engine is still
    /// running, so this waits for the rooms to finish leaving and retries for
    /// a minute. Abandoned if anything started, resumed or stopped since (the
    /// generation moved on), the microphone took the session or a sound plays
    /// in it. `giveSessionBack` tries again after a light sound.
    private func releaseSession(leaving old: [RoomSoundSource], then mode: AudioSessionMode?) {
        let released = generation
        // Finish even though the app may be about to suspend.
        var task = UIBackgroundTaskIdentifier.invalid
        task = UIApplication.shared.beginBackgroundTask(withName: "riselight-release-audio") {
            UIApplication.shared.endBackgroundTask(task)
        }
        let leaving = old.map { $0.leave() }
        Task { @MainActor [weak self] in
            for room in leaving { await room.value }
            await self?.deactivateSession(released: released, then: mode)
            // Whatever there was to say about it must get out before iOS
            // suspends the app.
            await Self.outbox.emptied()
            UIApplication.shared.endBackgroundTask(task)
        }
    }

    private func deactivateSession(released: Int, then mode: AudioSessionMode?) async {
        for attempt in 0 ..< 17 {
            guard generation == released, !isCapturing, AudioSessionMode.intended != .nursery,
                  !lightSoundPlays, samplePlayer?.isPlaying != true else { return }
            if AudioSessionMode.deactivate() {
                // Inactive now, so a non-mixable category interrupts nothing.
                if let mode { AudioSessionMode.prepare(mode) }
                return
            }
            try? await Task.sleep(nanoseconds: attempt < 5 ? 400_000_000 : 5_000_000_000)
        }
        // Still active: stay mixable rather than interrupt other apps.
        print("RiseLight: gave up deactivating the audio session")
    }

    /// Back in the foreground after a suspend: rejoin from scratch.
    private func resume() {
        guard account != nil else { return }
        generation += 1
        removeNotifications([Self.suspendedNotificationId])
        playoutRestarts.reset()
        activatePlaybackSession()
        startSilence()
        startTicking()
        rooms.forEach { $0.resume() }
    }

    private func networkChanged(available: Bool, network: [String]) {
        let regained = available && !isNetworkAvailable
        let moved = regained || (self.network != nil && self.network != network)
        isNetworkAvailable = available
        networkGoneSince = available ? nil : networkGoneSince ?? Date()
        self.network = network
        guard isRunning else { return }
        rooms.forEach { $0.networkChanged(available: available, regained: regained) }
        if moved { rooms.forEach { $0.networkMoved() } }
    }

    // MARK: - Once a second

    private func onTick() {
        perform(talk.look(isSoundBack: !interruption.isInterrupted && silencePlayer?.isPlaying == true, now: ProcessInfo.processInfo.systemUptime))
        rooms.forEach { $0.look() }
        ensureAudioRunning()
        rearmWatchdog()
        rooms.forEach { $0.askAgainIfNurseryIsAbsent() }
        if let detectorTest {
            detectorTest.look()
            if detectorTest.isOver {
                rooms.forEach { $0.setTest(nil) }
                detectorTest.finish()
            }
        }
    }

    /// With the sound of the first room. False if none is listened to.
    func startDetectorTest() -> Bool {
        guard isRunning, let room = rooms.first else { return false }
        let test = AppleDetectorTest()
        detectorTest?.finish()
        detectorTest = test
        rooms.forEach { $0.setTest(nil) }
        room.setTest(test)
        return true
    }

    func detectorTestResult(_ answer: @escaping ([String: Any]) -> Void) {
        if let detectorTest { detectorTest.result(answer) } else { answer([:]) }
    }

    /// Every room a warning about the whole phone is about.
    private var roomNames: String? { MonitorAlertText.names(rooms.map(\.name)) }

    /// Keeps the "monitor stopped" notification pushed into the future while
    /// this runs. Not during an interruption: the "paused" warning covers it.
    private func rearmWatchdog() {
        guard isRunning, !interruption.isInterrupted,
              watchdog.shouldRearm(now: ProcessInfo.processInfo.systemUptime) else { return }
        // If the last one fired (iOS held the app long enough), take the
        // delivered banner down once the parent is back in the app, not while
        // it only got time in the background: the gap stays visible until seen.
        if UIApplication.shared.applicationState == .active {
            Self.notifications { $0.removeDeliveredNotifications(withIdentifiers: [Self.stoppedNotificationId]) }
        }
        postAlert(
            id: Self.stoppedNotificationId,
            text: .stopped(room: roomNames),
            after: watchdog.fireAfter
        )
    }

    private func disarmWatchdog() {
        watchdog.disarm()
        removeNotifications([Self.stoppedNotificationId])
    }

    /// The rooms changed: the next tick replaces the scheduled warning, which
    /// names them.
    private func renameWatchdog() { watchdog.disarm() }

    /// Backstop for interruptions and route changes: if a nursery's audio is
    /// subscribed but WebRTC's engine stopped, rejoin, which restarts it. One
    /// engine plays every room, so all of them have to let go of it.
    private func ensureAudioRunning() {
        guard isRunning else { return }
        updateRing()
        let now = ProcessInfo.processInfo.systemUptime
        // While a call has the session, don't fight it, but try now and then
        // (InterruptionTracker): it only reactivates once nothing more
        // important holds it.
        if interruption.isInterrupted {
            // The engine is meant to be stopped meanwhile: once the call ends,
            // WebRTC gets the full grace to restart it before we rejoin.
            _ = playoutRestarts.update(expected: false, running: false, now: now)
            _ = directRestarts.update(expected: false, running: false, now: now)
            rooms.forEach { $0.rejoinIfNothingArrives(interrupted: true) }
            guard interruption.shouldProbe(now: now),
                  (try? AVAudioSession.sharedInstance().setActive(true)) != nil else { return }
            resumeAfterInterruption()
            return
        }
        if silencePlayer?.isPlaying == false { silencePlayer?.play() }
        let engines = rooms.map(\.directEngine).filter(\.isNeeded)
        if directRestarts.update(expected: isDecodingExpected && !engines.isEmpty, running: engines.contains { $0.isRunning }, now: now) {
            activatePlaybackSession()
            DirectEngine.restart()
        }
        // Backs off on its own: rejoining cannot fix an engine that can't run,
        // and the drop alarm already tells the parent.
        if playoutRestarts.update(expected: rooms.contains(where: \.needsPlayout), running: playout.isRunning, now: now) {
            activatePlaybackSession()
            // Also one that is reconnecting: what it still holds would keep the
            // stopped engine from being replaced.
            rooms.forEach { $0.rejoin() }
            return
        }
        rooms.forEach { $0.rejoinIfNothingArrives(interrupted: false) }
    }

    // MARK: - Audio session, keep-alive and alarm

    /// Finding a call in progress counts as an interruption: monitoring that
    /// starts, switches rooms or returns during one is never told about it.
    /// False then.
    @discardableResult
    private func activatePlaybackSession() -> Bool {
        guard AudioSessionMode.apply(.parent, force: true) else {
            if interruption.foundHeld(now: ProcessInfo.processInfo.systemUptime) { warnInterrupted() }
            return false
        }
        try? AVAudioSession.sharedInstance().setPreferredIOBufferDuration(0.02)
        return true
    }

    private func startSilence() {
        if silencePlayer == nil {
            silencePlayer = try? AVAudioPlayer(data: ToneClip.silence())
            silencePlayer?.numberOfLoops = -1
        }
        silencePlayer?.play()
    }

    private func startAlarm(for room: RoomMonitor, cause: LossCause) {
        postAlert(
            id: notificationId(Self.dropNotificationId, for: room),
            text: .lost(room: room.name, cause: cause),
            level: .active
        )
        updateRing()
        // Nothing is known of the room now. After the warning, which it must not hold up.
        takeDownLoud([room])
    }

    /// Not merely behind iOS's own things, such as Control Center or a question: the page is still there then.
    var isShown: Bool { UIApplication.shared.applicationState != .background }

    /// A room is loud. In the open app its status line says so, and that is enough.
    private func tellOfLoud(_ room: RoomMonitor, _ alert: LoudAlerts.Alert) {
        guard tellsOfLoud, !isShown else { return }
        postAlert(
            id: notificationId(Self.loudNotificationId, for: room),
            text: .loud(room: room.name, alert),
            // The ring is about more than this.
            sound: !isRinging,
            level: .active,
            // iOS stacks what belongs together, the newest on top: a loud room must
            // not lie over the warning that another one is lost.
            thread: Self.loudNotificationId,
            through: Self.loudOutbox
        )
    }

    private func takeDownLoud(_ rooms: [RoomMonitor]) {
        guard !rooms.isEmpty else { return }
        removeNotifications(rooms.map { notificationId(Self.loudNotificationId, for: $0) }, through: Self.loudOutbox)
    }

    /// This room's alarm is over; another's goes on.
    private func stopAlarm(for room: RoomMonitor) {
        updateRing()
        removeNotifications([notificationId(Self.dropNotificationId, for: room)])
    }

    /// The only place that starts or stops the alarm's sound, one for every
    /// room: on while any of them has been lost for long enough and this device
    /// may ring. `resuming`: a call that stopped it is over.
    private func updateRing(resuming: Bool = false) {
        let mayRing = ring.rings(isCapturing: isCapturing)
        let due = rooms.filter { mayRing && $0.isRingDue }
        rooms.forEach { room in room.setRinging(!interruption.isInterrupted && due.contains { $0 === room }) }
        guard !due.isEmpty else {
            if isRinging { alarmPlayer?.stop() }
            isRinging = false
            return
        }
        // The call has the audio; `resumeAfterInterruption` comes back here.
        guard !interruption.isInterrupted else { return }
        if alarmPlayer == nil {
            alarmPlayer = try? AVAudioPlayer(data: ToneClip.alarm())
            alarmPlayer?.numberOfLoops = -1
        }
        if !isRinging {
            isRinging = true
            activatePlaybackSession()
            alarmPlayer?.currentTime = 0
        }
        if resuming || alarmPlayer?.isPlaying != true { alarmPlayer?.play() }
    }

    /// Each room next to another has its own, so neither replaces nor removes the other's.
    private func notificationId(_ id: String, for room: RoomMonitor) -> String {
        room.isAlongside ? "\(id)-\(room.nurseryId ?? "home")" : id
    }

    private func requestNotificationPermission() {
        let answered: @Sendable () -> Void = { [weak self] in
            Task { @MainActor in self?.refreshNotificationPermission() }
        }
        Self.notifications { center in
            center.getNotificationSettings { settings in
                guard settings.authorizationStatus == .notDetermined else { return }
                Self.notifications { center in
                    center.requestAuthorization(options: [.alert, .sound]) { _, _ in answered() }
                }
            }
        }
    }

    /// Reports whether the parent turned RiseLight's notifications off (or off
    /// the Lock Screen, or out of Time Sensitive, so Focus and Sleep hold them
    /// back), so the app can say so instead of the warnings going unseen on a
    /// locked phone at night.
    private func refreshNotificationPermission() {
        let answered: @Sendable (Bool, NotificationAnswer) -> Void = { [weak self] allowed, answer in
            Task { @MainActor in self?.notificationsAllowed(allowed, answer) }
        }
        Self.notifications { center in
            center.getNotificationSettings { settings in
                let isShown = settings.authorizationStatus != .denied
                    && settings.alertSetting != .disabled
                    && settings.lockScreenSetting != .disabled
                // .notSupported means the signed build lacks the Time Sensitive
                // entitlement, which no Settings switch fixes; release:ios
                // refuses to ship such a build. The warning about lost sound
                // needs none, so it still comes without.
                let allowed = isShown && settings.timeSensitiveSetting != .disabled
                answered(allowed, settings.authorizationStatus == .notDetermined ? .unanswered : isShown ? .allowed : .off)
            }
        }
    }

    /// The parent wants the notifications: iOS's question while it is
    /// unanswered, otherwise the app's page in Settings.
    func allowNotifications() {
        let answered: @Sendable () -> Void = { [weak self] in
            Task { @MainActor in self?.refreshNotificationPermission() }
        }
        Self.notifications { center in
            center.getNotificationSettings { settings in
                guard settings.authorizationStatus == .notDetermined else {
                    Task { @MainActor in
                        let page = if #available(iOS 16, *) { UIApplication.openNotificationSettingsURLString } else { UIApplication.openSettingsURLString }
                        if let url = URL(string: page) { await UIApplication.shared.open(url) }
                    }
                    return
                }
                Self.notifications { center in
                    center.requestAuthorization(options: [.alert, .sound]) { _, _ in answered() }
                }
            }
        }
    }

    private func notificationsAllowed(_ allowed: Bool, _ answer: NotificationAnswer) {
        let changed = notifications != answer
        notifications = answer
        defer { if changed { reportAll() } }
        rooms.forEach { $0.setNotificationsAllowed(allowed) }
        var next = idle
        next.notificationsAllowed = allowed
        if rooms.isEmpty { setIdle(next) } else { idle = next }
    }

    /// Warnings about the monitor are time-sensitive: they break through Focus
    /// and Sleep, because a phone that stopped listening overnight is exactly
    /// what the parent must not miss. Lost sound is a normal one (`level`), so
    /// the phone's own Silent and Focus settings decide; the ring is for more.
    /// `sound: false` is for news the parent caused themselves; an iPad and a
    /// nursery never make one. `after` nil delivers now.
    private func postAlert(id: String, text: MonitorAlertText, after delay: TimeInterval? = nil, sound: Bool = true, level: UNNotificationInterruptionLevel = .timeSensitive, thread: String = "", through outbox: Outbox = NurseryAudioController.outbox) {
        let content = UNMutableNotificationContent()
        content.title = text.title
        content.body = text.body
        // The model, because an app made for iPhone calls itself one on an iPad.
        content.sound = sound && ring.notificationsSound(isPad: Self.isPad, isCapturing: isCapturing) ? .default : nil
        content.interruptionLevel = level
        content.threadIdentifier = thread
        let trigger = delay.map { UNTimeIntervalNotificationTrigger(timeInterval: $0, repeats: false) }
        let request = UNNotificationRequest(identifier: id, content: content, trigger: trigger)
        outbox.post(id) { Self.service.add(request) }
    }

    /// A slow service may still be putting one up that was posted just before,
    /// and then it stays after all: hence once more, two seconds later.
    private func removeNotifications(_ ids: [String], through outbox: Outbox = NurseryAudioController.outbox) {
        outbox.takeDown(ids, againAfter: 2) {
            Self.service.removePendingNotificationRequests(withIdentifiers: ids)
            Self.service.removeDeliveredNotifications(withIdentifiers: ids)
        } later: { left in
            Self.service.removeDeliveredNotifications(withIdentifiers: left)
        }
    }

    // MARK: - System events

    private func observeSystem() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init)
            let reason = (note.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt).flatMap(AVAudioSession.InterruptionReason.init)
            MainActor.assumeIsolated {
                if type == .began, reason != .appWasSuspended {
                    self?.interruptionBegan()
                } else if type == .ended {
                    self?.resumeAfterInterruption()
                }
            }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
            let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt).flatMap(AVAudioSession.RouteChangeReason.init)
            MainActor.assumeIsolated { self?.routeChanged(reason) }
        })
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.cutTalk()
                self.perform(self.policy.didEnterBackground())
            }
        })
        observers.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.perform(self.policy.didReturnToForeground())
            }
        })
        observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            // Opening the app is the parent asking for the monitor back, even if
            // the app that interrupted us never said it was done.
            MainActor.assumeIsolated {
                guard let self else { return }
                self.perform(self.policy.didReturnToForeground())
                // Back from Settings, maybe with notifications turned on.
                self.refreshNotificationPermission()
                // The page shows which room is loud.
                self.takeDownLoud(self.rooms)
                // Or with Local Network turned on.
                if self.isRunning { self.rooms.forEach { $0.networkMoved() } }
                guard self.interruption.isInterrupted else { return }
                self.resumeAfterInterruption()
            }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            // Handled synchronously: a queued task could otherwise rebuild the
            // players after monitoring had been stopped or revoked.
            MainActor.assumeIsolated {
                guard let self, self.isRunning else { return }
                self.silencePlayer = nil
                self.alarmPlayer = nil
                self.isRinging = false
                self.activatePlaybackSession()
                self.startSilence()
                DirectEngine.restart()
                self.updateRing()
                self.rooms.forEach { $0.connect() }
            }
        })
    }

    /// A call or Siri took the audio session (other apps' media mixes with us
    /// and does not interrupt). A call ends and we resume; if it never hands the
    /// session back, iOS suspends us. Warn the parent unless the interruption is
    /// over within 15s (Siri, a quick sound), since after that nothing here can
    /// run until the app is opened.
    private func interruptionBegan() {
        guard isRunning else { return }
        let now = ProcessInfo.processInfo.systemUptime
        // iOS may take the page's microphone for a call that took the sound, and
        // never say that it is over. Then it is tried for soon, not in five minutes.
        if talk.isAround(now: now) { interruption.foundHeld(now: now) } else { interruption.announced(now: now) }
        perform(talk.soundTaken(now: now))
        warnInterrupted()
    }

    private func warnInterrupted() {
        // iOS may suspend us now; this warning says why, so the watchdog's
        // "stopped" one would only repeat it.
        disarmWatchdog()
        postAlert(
            id: Self.pausedNotificationId,
            text: .interrupted(room: roomNames),
            after: 15
        )
    }

    /// Headphones connecting or disconnecting: .playback falls back to the
    /// speaker by itself; keep our players going and check WebRTC soon. Not
    /// during an interruption (calls move the route around), and not for
    /// category changes, which we cause ourselves.
    private func routeChanged(_ reason: AVAudioSession.RouteChangeReason?) {
        guard isRunning, !interruption.isInterrupted else { return }
        switch reason {
        case .categoryChange, .override, .routeConfigurationChange, .wakeFromSleep:
            return
        default:
            break
        }
        startSilence()
        updateRing()
        playoutRestarts.allowRestartAfterRouteChange()
        directRestarts.allowRestartAfterRouteChange()
        expectDecoding(after: 3)
    }

    private func clearPausedNotification() {
        removeNotifications([Self.pausedNotificationId])
    }

    private func resumeAfterInterruption() {
        guard isRunning else { return }
        // Opening the app during a call gets here too: it is only over once
        // the session is ours, and the warning stays until then.
        guard activatePlaybackSession() else { return }
        if interruption.isInterrupted { rooms.forEach { $0.holdLoss() } }
        interruption.ended()
        clearPausedNotification()
        startSilence()
        updateRing(resuming: true)
        // WebRTC gets the policy's grace to restart its own engine; after that
        // a rejoin forces it, without waiting out earlier backoff.
        playoutRestarts.allowRestartNow()
        directRestarts.allowRestartNow()
        expectDecoding(after: 5)
    }

    private func expectDecoding(after seconds: TimeInterval) {
        decodingExpectedFrom = max(decodingExpectedFrom, ProcessInfo.processInfo.systemUptime + seconds)
    }

    // MARK: - Teardown

    /// `restoreSession` gives the audio session back (without interrupting
    /// other apps) and leaves it in the light-sound category; `start` skips it
    /// because it takes the session again right away. A no-op when nothing is
    /// running, so a repeated stop cannot cancel a release still in progress.
    /// `reports: false` is for callers that say more about the rooms themselves.
    private func teardown(restoreSession: Bool = true, reports: Bool = true) {
        guard account != nil else { return }
        cutTalk()
        idle = status
        generation += 1
        tick?.invalidate()
        tick = nil
        let ended = rooms
        rooms = []
        account = nil
        localNetwork.stop()
        localNetworkQuestion?.cancel()
        localNetworkQuestion = nil
        // Leaving takes a moment; none is heard meanwhile.
        let old = ended.compactMap { $0.end() }
        policy.stopped()
        ended.forEach(stopAlarm)
        takeDownLoud(ended)
        silencePlayer?.stop()
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
        observers.removeAll()
        interruption.ended()
        clearPausedNotification()
        disarmWatchdog()
        removeNotifications([Self.suspendedNotificationId])
        if restoreSession {
            // Also when stopped while suspended: the session is already given
            // back, but its category is still the mixable parent one.
            releaseSession(leaving: old, then: .light)
        } else {
            old.forEach { $0.leave() }
        }
        if reports { ended.forEach(reportStopped) }
    }
}

// MARK: - What the rooms report

extension NurseryAudioController: RoomMonitorHost {
    var isInterrupted: Bool { interruption.isInterrupted }
    var isPlayoutRunning: Bool { playout.isRunning }
    var isDecodingExpected: Bool { !isInterrupted && ProcessInfo.processInfo.systemUptime >= decodingExpectedFrom }

    func direct(for nurseryId: String?) -> DirectWay? {
        guard let account, let directMemory, let home = directMemory.room(for: nurseryId) else { return nil }
        let key = "\(account.deviceId)/\(home.id)"
        let room = directRooms[key] ?? DirectRoom(identity: DirectIdentity(account: account, nurseryId: home.id))
        directRooms[key] = room
        return (home, room, directMemory.isAway, directMemory.isHomeOnly == true)
    }

    func directIs(on: Bool, home: DirectMemory.Home?, homeOnly: Bool) {
        guard on, let account else { return setDirect(nil) }
        var memory = directMemory ?? DirectMemory(deviceId: account.deviceId)
        memory.home = home ?? memory.home
        memory.isHomeOnly = homeOnly ? true : nil
        if homeOnly { memory.isAway = false }
        setDirect(memory)
    }

    func played(directly: Bool) {
        var memory = directMemory
        memory?.isAway = !directly
        setDirect(memory)
    }

    var localNetworkNow: HomePath.LocalNetwork { localNetworkQuestion != nil ? .asking : isLocalNetworkBlocked ? .denied : .allowed }

    func foundNursery(host: String, port: UInt16) {
        localNetwork.waitsForAnswer = directMemory?.isHomeOnly == true
        localNetwork.look(at: host, port: port)
    }

    private func setDirect(_ memory: DirectMemory?) {
        guard memory != directMemory else { return }
        directMemory = memory
        if memory == nil {
            localNetwork.stop()
            localNetworkQuestion?.cancel()
            localNetworkQuestion = nil
            isLocalNetworkBlocked = false
            rooms.forEach { $0.setLocalNetworkBlocked(false) }
        }
        UserDefaults.standard.set(memory?.data, forKey: Self.directKey)
    }

    func statusChanged(of room: RoomMonitor) {
        guard rooms.contains(where: { $0 === room }) else { return }
        applyBoosts()
        if room.isAlongside { onStatus?(room.status) } else { report(room.status) }
    }

    func remember(_ nurseryId: String?) {
        guard knownRooms?.insert(nurseryId) == true else { return }
        UserDefaults.standard.set(knownRooms?.data, forKey: Self.knownRoomsKey)
    }

    func alarmStarted(in room: RoomMonitor, cause: LossCause) { startAlarm(for: room, cause: cause) }
    func alarmCleared(in room: RoomMonitor) { stopAlarm(for: room) }
    func isLoud(_ room: RoomMonitor, _ alert: LoudAlerts.Alert) { tellOfLoud(room, alert) }

    /// The server refused this phone, so every room ends.
    func accessRemoved() {
        guard let account else { return }
        refusedDeviceIds.insert(account.deviceId)
        UserDefaults.standard.removeObject(forKey: Self.knownRoomsKey)
        setDirect(nil)
        let last = status
        let ended = rooms
        teardown(reports: false)
        let refused = RoomStatus(muted: last.muted, refusedDeviceId: account.deviceId, notificationsAllowed: last.notificationsAllowed)
        if ended.contains(where: \.isAlongside) { idle = refused } else { setIdle(refused) }
        for room in ended where room.isAlongside {
            var status = refused
            status.muted = room.status.muted
            status.nurseryId = room.nurseryId
            status.nurseryName = room.name
            status.sound = .init()
            onStatus?(status)
        }
        // Often happens with the phone locked overnight: never stop silently.
        postAlert(
            id: Self.removedNotificationId,
            text: .removed
        )
    }

    /// The family removed this room on purpose, so this is no alarm, but the
    /// phone may be locked with the parent relying on it: say it plainly. Never
    /// carries on in another room instead; the parent chooses one. A room next
    /// to it plays on.
    func nurseryRemoved(_ room: RoomMonitor, name: String?) {
        guard rooms.contains(where: { $0 === room }) else { return }
        let removedId = room.nurseryId ?? room.status.nurseryId
        if room.nurseryId == nil { setDirect(directMemory.map { DirectMemory(deviceId: $0.deviceId) }) }
        knownRooms?.remove(room.nurseryId)
        if let removedId { knownRooms?.remove(removedId) }
        UserDefaults.standard.set(knownRooms?.data, forKey: Self.knownRoomsKey)
        let last = room.status
        let name = name ?? (room.isAlongside ? room.name : nil)
        end(room, reports: false)
        let removed = RoomStatus(
            muted: last.muted, nurseryRemoved: true, notificationsAllowed: last.notificationsAllowed,
            nurseryId: removedId, nurseryName: name, sound: room.isAlongside ? .init() : nil
        )
        if room.isAlongside { onStatus?(removed) } else { setIdle(removed) }
        postAlert(
            id: notificationId(Self.nurseryRemovedNotificationId, for: room),
            text: .nurseryRemoved(room: name, stillListening: roomNames)
        )
    }

    /// No alarm: nothing was lost, this phone never got there. The page says so,
    /// and starts it again when asked to, or when the phone may be home. With the app
    /// not in front the parent may be relying on it: never stop silently.
    func outOfReach(_ room: RoomMonitor, _ why: HomePath.OutOfReach) {
        guard rooms.contains(where: { $0 === room }) else { return }
        let last = room.status
        end(room, reports: false)
        // It may be turned on before the next start, which finds out again.
        if why == .notAllowed { isLocalNetworkBlocked = false }
        let stopped = RoomStatus(
            muted: last.muted, outOfReach: why, notificationsAllowed: last.notificationsAllowed,
            nurseryId: last.nurseryId, nurseryName: last.nurseryName, sound: room.isAlongside ? .init() : nil
        )
        if room.isAlongside { onStatus?(stopped) } else { setIdle(stopped) }
        guard UIApplication.shared.applicationState != .active else { return }
        postAlert(id: notificationId(Self.outOfReachNotificationId, for: room), text: .outOfReach(room: room.name, why))
    }
}

// MARK: - Playout probe

/// Sits in LiveKit's audio-engine observer chain to see the AVAudioEngine that
/// plays remote audio, so health reflects whether it is really running rather
/// than what the SDK last recorded.
final class PlayoutProbe: AudioEngineObserver, @unchecked Sendable {
    var next: (any AudioEngineObserver)?
    private let lock = NSLock()
    private weak var engine: AVAudioEngine?
    private var playoutEnabled = false

    var isRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return playoutEnabled && engine?.isRunning == true
    }

    private func record(_ engine: AVAudioEngine?, playout: Bool) {
        lock.lock()
        self.engine = engine
        playoutEnabled = playout
        lock.unlock()
    }

    func engineWillStart(_ engine: AVAudioEngine, isPlayoutEnabled: Bool, isRecordingEnabled: Bool) -> Int {
        record(engine, playout: isPlayoutEnabled)
        return next?.engineWillStart(engine, isPlayoutEnabled: isPlayoutEnabled, isRecordingEnabled: isRecordingEnabled) ?? 0
    }

    func engineDidStop(_ engine: AVAudioEngine, isPlayoutEnabled: Bool, isRecordingEnabled: Bool) -> Int {
        record(engine, playout: false)
        return next?.engineDidStop(engine, isPlayoutEnabled: isPlayoutEnabled, isRecordingEnabled: isRecordingEnabled) ?? 0
    }

    func engineWillRelease(_ engine: AVAudioEngine) -> Int {
        record(nil, playout: false)
        return next?.engineWillRelease(engine) ?? 0
    }
}

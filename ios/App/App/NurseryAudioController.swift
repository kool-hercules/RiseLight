import AVFoundation
import Foundation
import LiveKit
import MonitorCore
import Network
import os
import UIKit
@preconcurrency import UserNotifications

/// Plays the nursery's audio on the parent iPhone, locked or not.
///
/// The web view is frozen in the background, so everything that must keep
/// working overnight lives here: joining the room audio-only, fetching a fresh
/// media token on every (re)connect, reconnecting with backoff, recovering from
/// interruptions and route changes, and the drop alarm. The audio session is
/// mixable, so other apps' media plays alongside the nursery; with Background
/// sound off everything is suspended while the app is in the background.
@MainActor
final class NurseryAudioController: NSObject {
    enum State: String {
        /// `paused`: Background sound is off and the app is in the background,
        /// so nothing plays and the drop alarm is off until the app is opened.
        case stopped, connecting, connected, reconnecting, offline, paused
    }

    struct Status: Equatable {
        var state: State = .stopped
        var muted = false
        var nurseryPresent = false
        var alerting = false
        var accessRemoved = false
        /// `nurseryId` was removed from the family; stopped, with no alarm.
        var nurseryRemoved = false
        /// False when the parent turned off RiseLight's notifications: a drop,
        /// a removal or iOS stopping the app can then only be heard, not seen.
        var notificationsAllowed = true
        /// The room this is about, once the server confirmed it.
        var nurseryId: String?
        var nurseryName: String?

        var dictionary: [String: Any] {
            var values: [String: Any] = [
                "state": state.rawValue, "muted": muted, "nurseryPresent": nurseryPresent,
                "alerting": alerting, "accessRemoved": accessRemoved, "nurseryRemoved": nurseryRemoved,
                "notificationsAllowed": notificationsAllowed
            ]
            values["nurseryId"] = nurseryId
            values["nurseryName"] = nurseryName
            return values
        }
    }

    private struct Credential: Equatable {
        let apiBase: URL
        let deviceId: String
        let secret: String
        /// The room to play; nil is the device's home nursery.
        let nurseryId: String?
    }

    private static let dropNotificationId = "riselight-monitor-drop"
    private static let pausedNotificationId = "riselight-monitor-paused"
    /// The Background sound setting suspended monitoring.
    private static let suspendedNotificationId = "riselight-monitor-suspended"
    /// The server refused this device: monitoring stopped for good.
    private static let removedNotificationId = "riselight-monitor-removed"
    /// The room was removed from the family: monitoring stopped until the
    /// parent chooses another.
    private static let nurseryRemovedNotificationId = "riselight-monitor-nursery-removed"
    /// The dead man's switch (StopWatchdog): fires only if the app dies.
    private static let stoppedNotificationId = "riselight-monitor-stopped"

    private static let knownRoomsKey = "riselight-monitor-known-rooms"

    var onStatus: ((Status) -> Void)?
    private(set) var status = Status() {
        didSet {
            guard status != oldValue else { return }
            onStatus?(status)
        }
    }

    var isActive: Bool { credential != nil }

    private var credential: Credential?
    /// The room's name for alerts; nil while the family has only one nursery.
    private var roomName: String?
    /// Devices the server refused (401/403) while this app has been running.
    /// They never start again; a new pairing brings a new device ID.
    private var refusedDeviceIds: Set<String> = []
    /// Watches the real AVAudioEngine that plays the nursery.
    private let playout = PlayoutProbe()
    /// Listening boost: watches the nursery's level and picks a gain that
    /// stays under clipping. Held strongly here; LiveKit keeps renderers weakly.
    private let boostMeter = BoostMeter()
    private var room: Room?
    /// Bumped on every connect/stop so a stale async connect cannot win.
    private var generation = 0
    private var backoff = ReconnectBackoff()
    private var retryTask: Task<Void, Never>?
    private let drop = DropAlertTimer(threshold: 30)
    /// Rooms that alarm from the start, across launches.
    private var knownRooms: KnownRooms?
    private var absence = AbsentNurseryCheck()
    private var tick: Timer?
    /// Rejoins (which restart a stopped playout engine) with their own backoff.
    private var playoutRestarts = PlayoutRestartPolicy()
    /// Whether the nursery's sound really arrives on the current connection.
    private var evidence = SoundEvidence()
    /// Rejoins because a subscribed microphone delivers nothing. With
    /// `SoundEvidence.arrivalWindow`, the first is 10s after sound stopped.
    private var arrivalRestarts = PlayoutRestartPolicy(grace: 7, interval: 20, maximumInterval: 120)
    private let log = Logger(subsystem: "com.riselight.app", category: "monitor")
    private var watchdog = StopWatchdog()
    /// A phone call or Siri holding the audio session.
    private var interruption = InterruptionTracker()
    private var lastSubscribeAttempt = Date.distantPast
    /// Ticks in a row the nursery's microphone stayed unsubscribed.
    private var subscribeFailures = 0
    private var observers: [NSObjectProtocol] = []
    private let path = NWPathMonitor()
    private var networkAvailable = true
    private var alarmPlayer: AVAudioPlayer?
    private var silencePlayer: AVAudioPlayer?
    /// Decides when the Background sound setting suspends and resumes playback.
    private var policy = BackgroundPolicy()
    /// Playing, not suspended for the background.
    private var isRunning: Bool { credential != nil && !policy.isSuspended }

    override init() {
        super.init()
        // At most one apply is queued at a time (each sets the track volume,
        // which blocks on WebRTC's signaling thread); it applies the latest gain.
        boostMeter.onChange = { [weak self] in
            Task { @MainActor in self?.applyVolume(meterChange: true) }
        }
        path.pathUpdateHandler = { [weak self] update in
            let available = update.status == .satisfied
            Task { @MainActor in self?.networkChanged(available: available) }
        }
        path.start(queue: .global(qos: .utility))
    }

    // MARK: - Commands

    /// Starting with another `nurseryId` while running switches rooms. Naming
    /// one means the parent chose it, so the drop alarm is armed from the start.
    func start(apiBase: URL, deviceId: String, secret: String, nurseryId: String? = nil, nurseryName: String? = nil, muted: Bool? = nil) {
        let next = Credential(apiBase: apiBase, deviceId: deviceId, secret: secret, nurseryId: nurseryId)
        if next == credential, status.state != .stopped {
            if let muted { setMuted(muted) }
            return
        }
        // The home nursery was playing without being named, and the parent has
        // now chosen it: keep playing, but from here on its silence must alarm.
        if let credential, let nurseryId, credential.nurseryId == nil, nurseryId == status.nurseryId,
           credential == Credential(apiBase: apiBase, deviceId: deviceId, secret: secret, nurseryId: nil) {
            remember(nurseryId)
            drop.arm()
            if let muted { setMuted(muted) }
            return
        }
        let switchingRooms = credential?.deviceId == deviceId && credential?.nurseryId != nurseryId
        guard !refusedDeviceIds.contains(deviceId) else {
            teardown()
            status = Status(muted: status.muted, accessRemoved: true, notificationsAllowed: status.notificationsAllowed)
            return
        }
        teardown(restoreSession: false)
        credential = next
        roomName = nurseryName
        status = Status(state: .connecting, muted: muted ?? status.muted, notificationsAllowed: status.notificationsAllowed)
        let startAction = policy.started(inBackground: UIApplication.shared.applicationState == .background)
        drop.reset()
        // The parent chose this room (whether or not anything was playing: after
        // a removal nothing is), or has heard it before (this may be a
        // relaunch): if no sound ever comes from it, that must alarm, not wait
        // quietly as on a first start.
        knownRooms = KnownRooms(stored: UserDefaults.standard.data(forKey: Self.knownRoomsKey), deviceId: deviceId)
        if switchingRooms { remember(nurseryId) }
        if knownRooms?.armsFromStart(nurseryId) == true {
            UserDefaults.standard.set(knownRooms?.data, forKey: Self.knownRoomsKey)
            drop.arm()
        }
        backoff.reset()
        absence.reset()
        playoutRestarts.reset()
        arrivalRestarts.reset()
        // A loud sound from the last session must not hold this one's gain down.
        boostMeter.reset()
        // A warning from an earlier run (the app was killed, or this device was
        // removed and re-paired) no longer applies.
        removeNotifications([Self.stoppedNotificationId, Self.removedNotificationId, Self.nurseryRemovedNotificationId])

        // We own the session: LiveKit's automatic handling would deactivate it
        // whenever the room drops, which suspends the app before the alarm.
        AudioManager.shared.audioSession.isAutomaticConfigurationEnabled = false
        AudioManager.shared.set(engineObservers: [playout, AudioManager.shared.audioSession, AudioManager.shared.mixer])
        activatePlaybackSession()
        startSilence()
        observeSystem()
        requestNotificationPermission()
        refreshNotificationPermission()
        tick = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.onTick() }
        }
        connect()
        // Started already in the background with Background sound off: no
        // background transition is coming, so suspend now (resumes on return).
        perform(startAction)
    }

    func stop() {
        teardown()
        status = Status(muted: status.muted, accessRemoved: status.accessRemoved, notificationsAllowed: status.notificationsAllowed)
    }

    /// The app has reason to think the room was removed: leave it and ask the
    /// server. While suspended, `resume` asks anyway.
    func recheck() {
        guard isRunning else { return }
        connect()
    }

    /// A rename, or a second nursery joining the family, while running.
    func setNurseryName(_ name: String?, for nurseryId: String) {
        guard let credential, nurseryId == status.nurseryId ?? credential.nurseryId else { return }
        roomName = name
        status.nurseryName = name
    }

    func setMuted(_ muted: Bool) {
        status.muted = muted
        applyVolume()
    }

    /// Listening boost, a linear gain from 1 (as sent) to 10 (+20 dB),
    /// backed off automatically while a loud sound would clip.
    func setBoost(_ gain: Double) {
        boostMeter.setBoost(gain)
        applyVolume()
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

    /// Leaves the room and gives the audio session back, keeping the credential
    /// so `resume` can pick up where it left off. The drop alarm can't sound
    /// meanwhile (leaving on purpose is not a drop) but stays armed for it.
    private func suspend() {
        guard credential != nil else { return }
        generation += 1
        retryTask?.cancel()
        retryTask = nil
        tick?.invalidate()
        tick = nil
        let old = room
        room = nil
        drop.restart()
        stopAlarm()
        silencePlayer?.stop()
        interruption.ended()
        clearPausedNotification()
        disarmWatchdog()
        subscribeFailures = 0
        status = Status(
            state: .paused, muted: status.muted, notificationsAllowed: status.notificationsAllowed,
            nurseryId: status.nurseryId, nurseryName: status.nurseryName
        )
        // Leaving the app on purpose, but the parent may be locking the phone
        // for the night: say plainly that it is not listening.
        // The parent left on purpose, so no sound; still time-sensitive, so a
        // Sleep Focus doesn't hide that the nursery is unmonitored tonight.
        postAlert(
            id: Self.suspendedNotificationId,
            text: .suspended(room: roomName),
            sound: false
        )
        releaseSession(leaving: old, then: nil)
    }

    /// Leaves the room, then gives the audio session back (other apps' audio
    /// resumes) and optionally switches to `mode`'s category without
    /// activating it. iOS refuses to deactivate while WebRTC's engine is still
    /// running, so this waits for the room to finish leaving and retries a
    /// few times. Abandoned if anything started, resumed or stopped since (the
    /// generation moved on) or someone else took the session.
    private func releaseSession(leaving old: Room?, then mode: AudioSessionMode?) {
        let released = generation
        // Finish even though the app may be about to suspend.
        var task = UIBackgroundTaskIdentifier.invalid
        task = UIApplication.shared.beginBackgroundTask(withName: "riselight-release-audio") {
            UIApplication.shared.endBackgroundTask(task)
        }
        Task { @MainActor [weak self] in
            defer { UIApplication.shared.endBackgroundTask(task) }
            await old?.disconnect()
            for _ in 0 ..< 5 {
                guard self?.generation == released, AudioSessionMode.intended == .parent else { return }
                if AudioSessionMode.deactivate() {
                    // Inactive now, so a non-mixable category interrupts nothing.
                    if let mode { AudioSessionMode.prepare(mode) }
                    return
                }
                try? await Task.sleep(nanoseconds: 400_000_000)
            }
            // Still active: stay mixable rather than interrupt other apps.
            print("RiseLight: gave up deactivating the audio session")
        }
    }

    /// Back in the foreground after a suspend: rejoin from scratch.
    private func resume() {
        guard credential != nil else { return }
        removeNotifications([Self.suspendedNotificationId])
        // Still armed: a nursery that went away while the app was closed alarms.
        drop.restart()
        backoff.reset()
        playoutRestarts.reset()
        arrivalRestarts.reset()
        boostMeter.reset()
        activatePlaybackSession()
        startSilence()
        tick = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.onTick() }
        }
        connect()
    }

    // MARK: - Connection

    private func connect() {
        guard let credential else { return }
        generation += 1
        let attempt = generation
        retryTask?.cancel()
        retryTask = nil
        if let old = room {
            room = nil
            Task { await old.disconnect() }
        }
        evidence.reset()
        _ = boostMeter.takeLevel()
        status.state = [.stopped, .connecting, .paused].contains(status.state) ? .connecting : (networkAvailable ? .reconnecting : .offline)
        evaluate()

        Task { @MainActor in
            let result = await fetchToken(credential)
            // A refusal for the credential still in use counts even if a newer
            // attempt has started: it must not be hidden by that attempt.
            if result == .accessRemoved, self.credential == credential {
                accessRemoved()
                return
            }
            if case let .nurseryRemoved(name) = result, self.credential == credential {
                nurseryRemoved(name: name)
                return
            }
            guard attempt == generation else { return }
            switch result {
            case .accessRemoved, .nurseryRemoved:
                // Handled above; for a credential no longer in use, ignored.
                break
            case .retry:
                scheduleRetry()
            case let .token(token, wsUrl, nursery):
                if let nursery {
                    roomName = nursery.isOnlyOne ? nil : nursery.name
                    status.nurseryId = nursery.id
                    status.nurseryName = roomName
                }
                let next = Room(delegate: self)
                room = next
                do {
                    try await next.connect(
                        url: wsUrl,
                        token: token,
                        connectOptions: ConnectOptions(autoSubscribe: false),
                        roomOptions: RoomOptions(adaptiveStream: false, dynacast: false, reportRemoteTrackStatistics: true)
                    )
                    guard attempt == generation else {
                        await next.disconnect()
                        return
                    }
                    backoff.reset()
                    status.state = .connected
                    subscribeToNurseryAudio()
                    evaluate()
                } catch {
                    guard attempt == generation else { return }
                    room = nil
                    await next.disconnect()
                    scheduleRetry()
                }
            }
        }
    }

    private func fetchToken(_ credential: Credential) async -> MediaTokenResult {
        var request = URLRequest(url: credential.apiBase.appendingPathComponent("media-token"), timeoutInterval: 15)
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue("Device \(credential.deviceId).\(credential.secret)", forHTTPHeaderField: "authorization")
        // Same client tag as utils/monitorApi.ts, so the server stops counting
        // this device as a legacy client.
        request.setValue("riselight-ios; api=2", forHTTPHeaderField: "x-riselight-client")
        request.httpBody = mediaTokenRequestBody(nurseryId: credential.nurseryId)
        do {
            let (body, response) = try await URLSession.shared.data(for: request)
            return MediaTokenResult(status: (response as? HTTPURLResponse)?.statusCode ?? 0, body: body, expecting: credential.nurseryId)
        } catch {
            return .retry
        }
    }

    private func scheduleRetry() {
        guard isRunning, !status.accessRemoved else { return }
        status.state = networkAvailable ? .reconnecting : .offline
        evaluate()
        let delay = backoff.nextDelay()
        retryTask?.cancel()
        retryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.connect()
        }
    }

    private func accessRemoved() {
        let wasMonitoring = credential != nil
        if let credential { refusedDeviceIds.insert(credential.deviceId) }
        UserDefaults.standard.removeObject(forKey: Self.knownRoomsKey)
        teardown()
        status = Status(muted: status.muted, accessRemoved: true, notificationsAllowed: status.notificationsAllowed)
        // Often happens with the phone locked overnight: never stop silently.
        guard wasMonitoring else { return }
        postAlert(
            id: Self.removedNotificationId,
            text: .removed
        )
    }

    /// The family removed this room on purpose, so this is no alarm, but the
    /// phone may be locked with the parent relying on it: say it plainly. Never
    /// carries on in another room; the parent chooses one.
    private func nurseryRemoved(name: String?) {
        guard let credential else { return }
        let removedId = credential.nurseryId ?? status.nurseryId
        knownRooms?.remove(credential.nurseryId)
        if let removedId { knownRooms?.remove(removedId) }
        UserDefaults.standard.set(knownRooms?.data, forKey: Self.knownRoomsKey)
        teardown()
        status = Status(
            muted: status.muted, nurseryRemoved: true, notificationsAllowed: status.notificationsAllowed,
            nurseryId: removedId, nurseryName: name
        )
        postAlert(
            id: Self.nurseryRemovedNotificationId,
            text: .nurseryRemoved(room: name)
        )
    }

    private func networkChanged(available: Bool) {
        let regained = available && !networkAvailable
        networkAvailable = available
        guard isRunning else { return }
        if status.state == .reconnecting || status.state == .offline {
            status.state = available ? .reconnecting : .offline
        }
        // Back online: try now instead of waiting out the backoff.
        if regained, retryTask != nil {
            backoff.reset()
            connect()
        }
    }

    // MARK: - Nursery audio

    /// The nursery's participant. Prefers one with a microphone published, in
    /// case a stale connection from the same nursery lingers in the room.
    /// The nursery to play. With a stale connection still in the room, the
    /// newest one that publishes audio, picked the same way on every call
    /// (the participants dictionary has no order).
    private func nursery(in room: Room) -> RemoteParticipant? {
        let nurseries = room.remoteParticipants.values
            .filter { isNurseryMetadata($0.metadata) }
            .sorted { ($0.joinedAt ?? .distantPast, $0.identity?.stringValue ?? "") > ($1.joinedAt ?? .distantPast, $1.identity?.stringValue ?? "") }
        return nurseries.first { !$0.audioTracks.isEmpty } ?? nurseries.first
    }

    private func subscribeToNurseryAudio() {
        guard let room, let nursery = nursery(in: room) else { return }
        for case let publication as RemoteTrackPublication in nursery.audioTracks where !publication.isSubscribed {
            Task { try? await publication.set(subscribed: true) }
        }
        applyVolume()
    }

    /// LiveKit ignores a repeated subscribe request, so a subscription that
    /// failed is retried by toggling it off and on; after three tries the room
    /// is rejoined.
    private func retryFailedSubscriptions() {
        guard status.state == .connected, let room, let nursery = nursery(in: room) else { return }
        let stuck = nursery.audioTracks.compactMap { $0 as? RemoteTrackPublication }.filter { $0.track == nil }
        guard !stuck.isEmpty else {
            subscribeFailures = 0
            return
        }
        guard Date().timeIntervalSince(lastSubscribeAttempt) > 5 else { return }
        lastSubscribeAttempt = Date()
        subscribeFailures += 1
        if subscribeFailures > 3 {
            subscribeFailures = 0
            connect()
            return
        }
        for publication in stuck {
            Task {
                try? await publication.set(subscribed: false)
                try? await publication.set(subscribed: true)
            }
        }
    }

    /// `meterChange`: called for the meter's queued onChange, which this
    /// consumes, so the next change can queue another.
    private func applyVolume(meterChange: Bool = false) {
        let gain = boostMeter.takeGain(consumingChange: meterChange)
        guard let room else { return }
        let measured = nursery(in: room)
        for participant in room.remoteParticipants.values {
            let isNursery = participant === measured
            for publication in participant.audioTracks {
                guard let track = publication.track as? RemoteAudioTrack else { continue }
                // Only the nursery that plays is boosted, and it alone drives
                // the clip guard: anything else (a stale connection) plays as
                // sent, so it can neither clip nor hold the gain down.
                // Idempotent: renderers are a set.
                if isNursery {
                    track.add(audioRenderer: boostMeter)
                } else {
                    track.remove(audioRenderer: boostMeter)
                }
                track.volume = status.muted ? 0 : (isNursery ? gain : 1)
            }
        }
    }

    /// Looks at what has arrived since the last tick. LiveKit refreshes a
    /// track's statistics once a second.
    private func recordSound() {
        let level = boostMeter.takeLevel()
        guard status.state == .connected, let room, let nursery = nursery(in: room) else { return }
        var received: [String: UInt64] = [:]
        for publication in nursery.audioTracks {
            received[publication.sid.stringValue] = publication.track?.statistics?.inboundRtpStream.first?.bytesReceived
        }
        evidence.record(received: received, level: level, now: ProcessInfo.processInfo.systemUptime)
        // The level comes only through the meter, so a track that somehow lost it
        // must not read as a dead microphone. Adding it twice does nothing.
        if level == nil {
            for publication in nursery.audioTracks {
                (publication.track as? RemoteAudioTrack)?.add(audioRenderer: boostMeter)
            }
        }
    }

    /// Healthy means the nursery's sound is arriving from a live microphone and
    /// being played (`ListeningSnapshot`). A publication or a subscription alone
    /// is not enough: either can be there while nothing is heard.
    private func evaluate() {
        let now = ProcessInfo.processInfo.systemUptime
        var snapshot: ListeningSnapshot?
        if let room, status.state == .connected, let nursery = nursery(in: room) {
            let microphone = nursery.audioTracks.first { $0.track != nil } ?? nursery.audioTracks.first
            snapshot = ListeningSnapshot(
                connected: true,
                microphonePublished: microphone != nil,
                microphoneSubscribed: microphone?.track != nil,
                microphoneMuted: microphone?.isMuted ?? false,
                soundArriving: evidence.isArriving(now: now),
                microphoneAlive: evidence.isMicrophoneAlive(now: now),
                playoutRunning: playout.isRunning,
                interrupted: interruption.isInterrupted
            )
        }
        let present = snapshot?.isHearingNursery ?? false
        status.nurseryPresent = present
        // During a call nothing is heard, so it doesn't count as having been.
        if present, !interruption.isInterrupted {
            remember(credential?.nurseryId)
            if let nurseryId = status.nurseryId { remember(nurseryId) }
        }
        guard isRunning else { return }
        if snapshot?.expectsSound == true { drop.arm() }
        switch drop.update(healthy: present, now: now) {
        case .alarmStarted:
            // Says which part failed, for a parent reporting a false alarm.
            log.notice("Drop alarm: \(snapshot.map { String(describing: $0) } ?? "not connected to the nursery", privacy: .public)")
            status.alerting = true
            startAlarm()
        case .alarmCleared:
            status.alerting = false
            stopAlarm()
        case nil:
            break
        }
    }

    private func remember(_ nurseryId: String?) {
        guard knownRooms?.insert(nurseryId) == true else { return }
        UserDefaults.standard.set(knownRooms?.data, forKey: Self.knownRoomsKey)
    }

    private func onTick() {
        retryFailedSubscriptions()
        recordSound()
        evaluate()
        ensureAudioRunning()
        rearmWatchdog()
        if absence.update(
            connected: status.state == .connected, nurseryInRoom: room.flatMap { nursery(in: $0) } != nil,
            now: ProcessInfo.processInfo.systemUptime
        ) {
            connect()
        }
    }

    /// Keeps the "monitor stopped" notification pushed into the future while
    /// this runs. Not during an interruption: the "paused" warning covers it.
    private func rearmWatchdog() {
        guard isRunning, !interruption.isInterrupted,
              watchdog.shouldRearm(now: ProcessInfo.processInfo.systemUptime) else { return }
        // If the last one fired (iOS held the app long enough), take the
        // delivered banner down once the parent is back in the app, not while
        // it only got time in the background: the gap stays visible until seen.
        if UIApplication.shared.applicationState == .active {
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [Self.stoppedNotificationId])
        }
        postAlert(
            id: Self.stoppedNotificationId,
            text: .stopped(room: roomName),
            after: watchdog.fireAfter
        )
    }

    private func disarmWatchdog() {
        watchdog.disarm()
        removeNotifications([Self.stoppedNotificationId])
    }

    /// Backstop for interruptions and route changes: if the nursery's audio is
    /// subscribed but WebRTC's engine stopped, rejoin, which restarts it.
    private func ensureAudioRunning() {
        guard isRunning else { return }
        // While a call has the session, don't fight it, but try now and then
        // (InterruptionTracker): it only reactivates once nothing more
        // important holds it.
        if interruption.isInterrupted {
            // The engine is meant to be stopped meanwhile: once the call ends,
            // WebRTC gets the full grace to restart it before we rejoin.
            _ = playoutRestarts.update(expected: false, running: false, now: ProcessInfo.processInfo.systemUptime)
            _ = arrivalRestarts.update(expected: false, running: false, now: ProcessInfo.processInfo.systemUptime)
            guard interruption.shouldProbe(now: ProcessInfo.processInfo.systemUptime),
                  (try? AVAudioSession.sharedInstance().setActive(true)) != nil else { return }
            resumeAfterInterruption()
            return
        }
        if silencePlayer?.isPlaying == false { silencePlayer?.play() }
        if status.alerting, alarmPlayer?.isPlaying == false { alarmPlayer?.play() }
        let now = ProcessInfo.processInfo.systemUptime
        var subscribed = false
        var sending = false
        if status.state == .connected, let room, let nursery = nursery(in: room) {
            subscribed = nursery.audioTracks.contains { $0.track != nil }
            // `.lost` is the server saying that it gets nothing from the nursery
            // either, which rejoining from here can't change. It doesn't always
            // know (a republished microphone looks fine); the backoff bounds that.
            sending = nursery.audioTracks.contains { $0.track != nil && !$0.isMuted } && nursery.connectionQuality != .lost
        }
        // Backs off on its own: rejoining cannot fix an engine that can't run,
        // and the drop alarm already tells the parent.
        if playoutRestarts.update(expected: subscribed, running: playout.isRunning, now: now) {
            activatePlaybackSession()
            connect()
            return
        }
        // Connected and subscribed, but nothing arrives. A fresh connection
        // brings the sound back; the alarm goes on until it does.
        if arrivalRestarts.update(expected: sending, running: evidence.isArriving(now: now), now: now) {
            log.notice("Rejoining: subscribed, but no audio arrives")
            connect()
        }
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

    private func startAlarm() {
        if alarmPlayer == nil {
            alarmPlayer = try? AVAudioPlayer(data: ToneClip.alarm())
            alarmPlayer?.numberOfLoops = -1
        }
        activatePlaybackSession()
        alarmPlayer?.currentTime = 0
        alarmPlayer?.play()

        postAlert(
            id: Self.dropNotificationId,
            text: .lost(room: roomName, connected: status.state == .connected)
        )
    }

    private func stopAlarm() {
        alarmPlayer?.stop()
        removeNotifications([Self.dropNotificationId])
    }

    private func requestNotificationPermission() {
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            guard settings.authorizationStatus == .notDetermined else { return }
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { [weak self] _, _ in
                Task { @MainActor in self?.refreshNotificationPermission() }
            }
        }
    }

    /// Reports whether the parent turned RiseLight's notifications off (or off
    /// the Lock Screen, or out of Time Sensitive, so Focus and Sleep hold them
    /// back), so the app can say so instead of the warnings going unseen on a
    /// locked phone at night.
    private func refreshNotificationPermission() {
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            let allowed = settings.authorizationStatus != .denied
                && settings.alertSetting != .disabled
                && settings.lockScreenSetting != .disabled
                // .notSupported means the signed build lacks the Time Sensitive
                // entitlement, which no Settings switch fixes; release:ios
                // refuses to ship such a build.
                && settings.timeSensitiveSetting != .disabled
            Task { @MainActor in self?.status.notificationsAllowed = allowed }
        }
    }

    /// Warnings about the monitor are time-sensitive: they break through Focus
    /// and Sleep, because a phone that stopped listening overnight is exactly
    /// what the parent must not miss. `sound: false` is for news the parent
    /// caused themselves. `after` nil delivers now.
    private func postAlert(id: String, text: MonitorAlertText, after delay: TimeInterval? = nil, sound: Bool = true) {
        let content = UNMutableNotificationContent()
        content.title = text.title
        content.body = text.body
        content.sound = sound ? .default : nil
        content.interruptionLevel = .timeSensitive
        let trigger = delay.map { UNTimeIntervalNotificationTrigger(timeInterval: $0, repeats: false) }
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: trigger))
    }

    private func removeNotifications(_ ids: [String]) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: ids)
        center.removeDeliveredNotifications(withIdentifiers: ids)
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
                self.activatePlaybackSession()
                self.startSilence()
                if self.status.alerting { self.startAlarm() }
                self.connect()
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
        interruption.announced(now: ProcessInfo.processInfo.systemUptime)
        warnInterrupted()
    }

    private func warnInterrupted() {
        // iOS may suspend us now; this warning says why, so the watchdog's
        // "stopped" one would only repeat it.
        disarmWatchdog()
        postAlert(
            id: Self.pausedNotificationId,
            text: .interrupted(room: roomName),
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
        if status.alerting, alarmPlayer?.isPlaying == false { alarmPlayer?.play() }
        playoutRestarts.allowRestartAfterRouteChange()
    }

    private func clearPausedNotification() {
        removeNotifications([Self.pausedNotificationId])
    }

    private func resumeAfterInterruption() {
        guard isRunning else { return }
        // Opening the app during a call gets here too: it is only over once
        // the session is ours, and the warning stays until then.
        guard activatePlaybackSession() else { return }
        interruption.ended()
        clearPausedNotification()
        startSilence()
        if status.alerting { alarmPlayer?.play() }
        // WebRTC gets the policy's grace to restart its own engine; after that
        // a rejoin forces it, without waiting out earlier backoff.
        playoutRestarts.allowRestartNow()
    }

    // MARK: - Teardown

    /// For a room being left: its sound must not be heard over the next one, nor
    /// its loudness hold the next one's boost down.
    private func silence(_ room: Room) {
        for participant in room.remoteParticipants.values {
            for publication in participant.audioTracks {
                guard let track = publication.track as? RemoteAudioTrack else { continue }
                track.remove(audioRenderer: boostMeter)
                track.volume = 0
            }
        }
    }

    /// `restoreSession` gives the audio session back (without interrupting
    /// other apps) and leaves it in the light-sound category; `start` skips it
    /// because it takes the session again right away. A no-op when nothing is
    /// running, so a repeated stop cannot cancel a release still in progress.
    private func teardown(restoreSession: Bool = true) {
        guard credential != nil else { return }
        generation += 1
        retryTask?.cancel()
        retryTask = nil
        tick?.invalidate()
        tick = nil
        let old = room
        room = nil
        credential = nil
        roomName = nil
        // Leaving takes a moment; don't be heard meanwhile.
        if let old { silence(old) }
        policy.stopped()
        drop.reset()
        boostMeter.reset()
        stopAlarm()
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
        } else if let old {
            Task { await old.disconnect() }
        }
    }
}

// MARK: - RoomDelegate

extension NurseryAudioController: RoomDelegate {
    nonisolated func room(_ room: Room, didUpdateConnectionState connectionState: ConnectionState, from _: ConnectionState) {
        Task { @MainActor in
            guard room === self.room else { return }
            switch connectionState {
            case .reconnecting: self.status.state = self.networkAvailable ? .reconnecting : .offline
            case .connected: self.status.state = .connected
            default: break
            }
            self.evaluate()
        }
    }

    nonisolated func room(_ room: Room, didDisconnectWithError _: LiveKitError?) {
        Task { @MainActor in
            // Ours and not asked for: LiveKit gave up resuming, the room was
            // rotated (revocation), or the server went away. A fresh token
            // decides which: a new room, or "access removed".
            guard room === self.room else { return }
            self.room = nil
            self.scheduleRetry()
        }
    }

    nonisolated func room(_ room: Room, participantDidConnect _: RemoteParticipant) {
        Task { @MainActor in self.roomChanged(room) }
    }

    nonisolated func room(_ room: Room, participantDidDisconnect _: RemoteParticipant) {
        Task { @MainActor in self.roomChanged(room) }
    }

    nonisolated func room(_ room: Room, participant _: Participant, didUpdateMetadata _: String?) {
        Task { @MainActor in self.roomChanged(room) }
    }

    nonisolated func room(_ room: Room, participant _: RemoteParticipant, didPublishTrack _: RemoteTrackPublication) {
        Task { @MainActor in self.roomChanged(room) }
    }

    nonisolated func room(_ room: Room, participant _: RemoteParticipant, didUnpublishTrack _: RemoteTrackPublication) {
        Task { @MainActor in self.roomChanged(room) }
    }

    nonisolated func room(_ room: Room, participant _: RemoteParticipant, didSubscribeTrack _: RemoteTrackPublication) {
        Task { @MainActor in self.roomChanged(room) }
    }

    private func roomChanged(_ room: Room) {
        guard room === self.room else {
            // A subscription that was still arriving when the room was left.
            silence(room)
            return
        }
        subscribeToNurseryAudio()
        evaluate()
    }
}

// MARK: - Listening boost

/// Measures each decoded buffer of the nursery's audio (WebRTC hands sinks the
/// audio before the track's volume is applied) and keeps the boost under
/// clipping with `BoostGuard`. Runs on LiveKit's renderer queue; `onChange`
/// asks the controller to apply the new gain on the main actor.
final class BoostMeter: NSObject, AudioRenderer, @unchecked Sendable {
    var onChange: (@Sendable () -> Void)?
    private let lock = NSLock()
    private var guardrail = BoostGuard()
    private var boost: Double = 1
    private var applied: Double = 1
    private var lastBuffer: TimeInterval?
    /// Sum of squares and count of the samples since `takeLevel`.
    private var energy: Double = 0
    private var samples = 0
    /// An onChange is on its way to the main actor; later changes ride on it.
    private var changeQueued = false

    /// The gain to play at now. `consumingChange` is true only for the
    /// queued onChange's own apply, which lets the next change queue again.
    func takeGain(consumingChange: Bool) -> Double {
        lock.lock()
        defer { lock.unlock() }
        if consumingChange { changeQueued = false }
        return applied
    }

    /// RMS of the audio decoded since the last call (1 is full scale), nil if
    /// there was none.
    func takeLevel() -> Double? {
        lock.lock()
        defer { lock.unlock() }
        guard samples > 0 else { return nil }
        let level = (energy / Double(samples)).squareRoot()
        energy = 0
        samples = 0
        return level
    }

    /// A new session: forget the last one's peaks and timing.
    func reset() {
        lock.lock()
        energy = 0
        samples = 0
        guardrail.reset()
        applied = boost
        lastBuffer = nil
        changeQueued = false
        lock.unlock()
    }

    func setBoost(_ value: Double) {
        lock.lock()
        boost = min(10, max(1, value.isFinite ? value : 1))
        applied = guardrail.gain(boost: boost)
        lock.unlock()
    }

    func render(pcmBuffer: AVAudioPCMBuffer) {
        let (peak, bufferEnergy, bufferSamples) = Self.measure(pcmBuffer)
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        let elapsed = lastBuffer.map { now - $0 } ?? 0
        lastBuffer = now
        energy += bufferEnergy
        samples += bufferSamples
        let next = guardrail.gain(boost: boost, bufferPeak: peak, elapsed: elapsed)
        let changed = BoostGuard.shouldApply(current: applied, next: next, boost: boost)
        if changed { applied = next }
        let notify = changed && !changeQueued
        if notify { changeQueued = true }
        lock.unlock()
        if notify { onChange?() }
    }

    /// The loudest sample, the sum of squares and the number of samples.
    private static func measure(_ buffer: AVAudioPCMBuffer) -> (peak: Double, energy: Double, samples: Int) {
        let frames = Int(buffer.frameLength)
        let channels = Int(buffer.format.channelCount)
        var energy: Double = 0
        if let data = buffer.floatChannelData {
            var peak: Float = 0
            for channel in 0 ..< channels {
                for frame in 0 ..< frames {
                    let sample = data[channel][frame]
                    peak = max(peak, abs(sample))
                    energy += Double(sample * sample)
                }
            }
            return (Double(peak), energy, frames * channels)
        }
        if let data = buffer.int16ChannelData {
            let scale = Double(Int16.max)
            var peak: Int32 = 0
            for channel in 0 ..< channels {
                for frame in 0 ..< frames {
                    let sample = Int32(data[channel][frame])
                    peak = max(peak, abs(sample))
                    energy += Double(sample * sample)
                }
            }
            return (Double(peak) / scale, energy / (scale * scale), frames * channels)
        }
        return (0, 0, 0)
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

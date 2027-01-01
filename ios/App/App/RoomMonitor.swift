import Foundation
import MonitorCore
import os

/// What the app shows about the sound of one room (utils/nativeMonitorAudio.ts).
struct RoomStatus: Equatable {
    enum State: String {
        /// `paused`: Background sound is off and the app is in the background,
        /// so nothing plays and the drop alarm is off until the app is opened.
        case stopped, connecting, connected, reconnecting, offline, paused
    }

    /// What is really coming from a room that is next to another on screen.
    struct Sound: Equatable {
        /// Arriving from a live microphone and playing, unless muted here. Not
        /// during a call.
        var isHeard = false
        /// It arrives, but only as digital silence.
        var isMicrophoneSilent = false
        var wasHeardBefore = false
        /// While the alarm is on: when the room was last heard, or was expected to be.
        var lostSince: Date?
    }

    var state: State = .stopped
    var muted = false
    var nurseryPresent = false
    var alerting = false
    /// The alarm sounds for it.
    var ringing = false
    /// The room is loud now. Only while the parent wants to be told, and never while it is lost.
    var loud = false
    /// The server refused this device. Named, because the next status may be
    /// about the link that has replaced it.
    var refusedDeviceId: String?
    var accessRemoved: Bool { refusedDeviceId != nil }
    /// `nurseryId` was removed from the family; stopped, with no alarm.
    var nurseryRemoved = false
    /// False when the parent turned off RiseLight's notifications: a drop,
    /// a removal or iOS stopping the app can then only be heard, not seen.
    var notificationsAllowed = true
    /// The room this is about, once the server confirmed it (from the start for
    /// a room next to another).
    var nurseryId: String?
    var nurseryName: String?
    /// Only for a room started next to another.
    var sound: Sound?
    enum Talker: String { case you, someone }
    /// A parent talks to the room, on this phone or another: nobody hears it meanwhile.
    var talks: Talker?
    /// The sound comes straight from the iPad, over the home Wi-Fi.
    var isDirect = false
    /// iOS keeps the app from the home network, so it can't. LiveKit plays instead.
    var localNetworkBlocked = false

    var dictionary: [String: Any] {
        var values: [String: Any] = [
            "state": state.rawValue, "muted": muted, "nurseryPresent": nurseryPresent,
            "alerting": alerting, "ringing": ringing, "accessRemoved": accessRemoved, "nurseryRemoved": nurseryRemoved,
            "notificationsAllowed": notificationsAllowed
        ]
        if loud { values["loud"] = true }
        values["refusedDeviceId"] = refusedDeviceId
        if isDirect { values["direct"] = true }
        values["talks"] = talks?.rawValue
        if localNetworkBlocked { values["localNetworkBlocked"] = true }
        values["nurseryId"] = nurseryId
        values["nurseryName"] = nurseryName
        if let sound {
            values["alongside"] = true
            values["heard"] = sound.isHeard
            values["microphoneSilent"] = sound.isMicrophoneSilent
            values["heardBefore"] = sound.wasHeardBefore
            values["lostSince"] = sound.lostSince.map { ($0.timeIntervalSince1970 * 1000).rounded() }
        }
        return values
    }
}

/// This phone's place in the family, the same for every room.
struct MonitorAccount: Equatable {
    let apiBase: URL
    let deviceId: String
    let secret: String

    /// A POST to our server, as this phone.
    private func answer(to path: String, body: Data) async throws -> (body: Data, status: Int) {
        var request = URLRequest(url: apiBase.appendingPathComponent(path), timeoutInterval: 15)
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue("Device \(deviceId).\(secret)", forHTTPHeaderField: "authorization")
        // Same client tag as utils/monitorApi.ts, so the server stops counting
        // this device as a legacy client.
        request.setValue("riselight-ios; api=2", forHTTPHeaderField: "x-riselight-client")
        request.httpBody = body
        let (data, response) = try await URLSession.shared.data(for: request)
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    func mediaToken(for nurseryId: String?) async -> MediaTokenResult {
        guard let answer = try? await answer(to: "media-token", body: mediaTokenRequestBody(nurseryId: nurseryId)) else { return .unreachable }
        return MediaTokenResult(status: answer.status, body: answer.body, expecting: nurseryId)
    }

    /// `path`: connection-ticket or direct-grant.
    func directAnswer(_ path: String, _ body: [String: String]) async -> DirectAnswer {
        guard let body = try? JSONSerialization.data(withJSONObject: body), let answer = try? await answer(to: path, body: body) else { return .failed }
        return DirectAnswer(status: answer.status, body: answer.body)
    }
}

/// What every room shares: the audio engine, the audio session, calls, the
/// network and the alarm's sound.
@MainActor
protocol RoomMonitorHost: AnyObject {
    /// Monitoring, not suspended for the background.
    var isRunning: Bool { get }
    var isNetworkAvailable: Bool { get }
    /// Since when there has been no network; nil while there is one.
    var networkGoneSince: Date? { get }
    /// A phone call or Siri holds the audio session.
    var isInterrupted: Bool { get }
    /// Of LiveKit's audio engine.
    var isPlayoutRunning: Bool { get }
    /// No call holds the audio, nor did one, or a change of headphones, just now.
    var isDecodingExpected: Bool { get }
    /// What to stream directly with, if our server said that this app may, and
    /// where it last played. Nil: LiveKit alone.
    func direct(for nurseryId: String?) -> (room: DirectMemory.Home, with: DirectRoom, isAway: Bool)?
    /// Our server said with a media token whether this app may stream directly.
    /// `home`: the home nursery, if the token was for that.
    func directIs(on: Bool, home: DirectMemory.Home?)
    func played(directly: Bool)
    /// Where the iPad is on the home network.
    func foundNursery(host: String, port: UInt16)
    func statusChanged(of room: RoomMonitor)
    /// The parent has heard this room, so from now on its silence alarms from the start.
    func remember(_ nurseryId: String?)
    func alarmStarted(in room: RoomMonitor, cause: LossCause)
    func alarmCleared(in room: RoomMonitor)
    /// The app is in front, so its page says which room is loud.
    var isShown: Bool { get }
    /// Worth telling the parent.
    func isLoud(_ room: RoomMonitor, _ alert: LoudAlerts.Alert)
    /// The server refused this phone.
    func accessRemoved()
    /// The family removed the room.
    func nurseryRemoved(_ room: RoomMonitor, name: String?)
}

/// Listens to one room: its connection, the proof that its sound arrives, its
/// alarm and its status. Nothing here is shared, so whatever happens to one room
/// can neither hide nor silence what happens to another.
@MainActor
final class RoomMonitor {
    /// The room asked for; nil is the device's home nursery.
    let nurseryId: String?
    /// Started next to another room, not as the only one.
    let isAlongside: Bool
    /// The room's name for alerts; nil while the family has only one nursery.
    private(set) var name: String?
    private(set) var status: RoomStatus {
        didSet {
            guard status != oldValue else { return }
            host?.statusChanged(of: self)
        }
    }

    private let account: MonitorAccount
    private weak var host: RoomMonitorHost?
    /// Stopped for good: whatever is still on its way no longer counts.
    private var hasEnded = false
    private var source: RoomSoundSource?
    /// Bumped on every connect/stop so a stale async connect cannot win.
    private var generation = 0
    private var backoff = ReconnectBackoff()
    private var retryTask: Task<Void, Never>?
    private let drop = DropAlertTimer(threshold: 30)
    /// Since when its sound has been gone, for the ring.
    private var loss = SoundLoss()
    /// Since when this phone has been connected without a nursery that has a microphone.
    private var missingSince: TimeInterval?
    private var absence = AbsentNurseryCheck()
    /// Whether the nursery's sound really arrives on the current connection.
    private var evidence = SoundEvidence()
    /// Rejoins because a subscribed microphone delivers nothing. With
    /// `SoundEvidence.arrivalWindow`, the first is 10s after sound stopped.
    private var arrivalRestarts = PlayoutRestartPolicy(grace: 7, interval: 20, maximumInterval: 120)
    /// Whether what arrives is the room's sound, or a parent talks to it.
    private var cover = TalkCover()
    /// Listening boost: watches the nursery's level and picks a gain that
    /// stays under clipping. Held strongly here; LiveKit keeps renderers weakly.
    private let meter = BoostMeter()
    /// Whether the room is loud; nil unless the parent wants to be told.
    private var loud: LoudWatch?
    private var lastSubscribeAttempt = Date.distantPast
    /// Ticks in a row the nursery's microphone stayed unsubscribed.
    private var subscribeFailures = 0
    /// When it was last heard, or began to be expected.
    private var lastHeard = Date()
    private let log = Logger(subsystem: "com.riselight.app", category: "monitor")

    init(account: MonitorAccount, nurseryId: String?, name: String?, isAlongside: Bool, status: RoomStatus, host: RoomMonitorHost) {
        self.account = account
        self.nurseryId = nurseryId
        self.name = name
        self.isAlongside = isAlongside
        self.status = status
        self.host = host
        // At most one apply is queued at a time (each sets the track volume,
        // which blocks on WebRTC's signaling thread); it applies the latest gain.
        meter.onChange = { [weak self] in
            Task { @MainActor in self?.applyVolume(meterChange: true) }
        }
    }

    // MARK: - Commands

    /// Its silence must alarm, even if it is never heard.
    func arm() { drop.arm() }

    /// Whether an app call that names `nurseryId` is about this room.
    func isRoom(_ nurseryId: String) -> Bool { nurseryId == status.nurseryId ?? self.nurseryId }

    func rename(_ name: String?) {
        self.name = name
        status.nurseryName = name
    }

    func setMuted(_ muted: Bool) {
        status.muted = muted
        applyVolume()
    }

    /// While the parent talks to this room. Not `muted`, which is the parent's
    /// choice and which the page keeps. Checked like any other room meanwhile.
    var isHushed = false {
        didSet {
            guard isHushed != oldValue else { return }
            lastHush = ProcessInfo.processInfo.systemUptime
            applyVolume()
        }
    }
    private var lastHush = -TimeInterval.infinity
    /// The iPad says that somebody talks a moment longer than this parent did.
    private static let ownTalkEnds: TimeInterval = 3

    /// Only what is heard: the meter looks at the sound before it. `ceiling`: see `BoostGuard`.
    func setBoost(_ gain: Double, ceiling: Double) {
        guard meter.setBoost(gain, ceiling: ceiling) else { return }
        applyVolume()
    }

    func setLoudAlerts(_ wanted: Bool) {
        meter.setListensForLoud(wanted)
        if !wanted {
            loud = nil
            status.loud = false
        } else if loud == nil {
            loud = LoudWatch()
        }
    }

    func setTest(_ test: AppleDetectorTest?) { meter.setTest(test) }

    func setLocalNetworkBlocked(_ blocked: Bool) { status.localNetworkBlocked = blocked }

    func setNotificationsAllowed(_ allowed: Bool) { status.notificationsAllowed = allowed }

    /// Leaves the room but keeps everything needed to `resume`. The alarm can't
    /// sound meanwhile (leaving on purpose is not a drop) but stays armed for it.
    func suspend() -> RoomSoundSource? {
        let old = letGo()
        drop.restart()
        subscribeFailures = 0
        var next = RoomStatus(
            state: .paused, muted: status.muted, notificationsAllowed: status.notificationsAllowed,
            nurseryId: status.nurseryId, nurseryName: status.nurseryName, localNetworkBlocked: status.localNetworkBlocked
        )
        if let sound = status.sound { next.sound = RoomStatus.Sound(wasHeardBefore: sound.wasHeardBefore) }
        status = next
        return old
    }

    /// Rejoins from scratch. Still armed: a nursery that went away meanwhile alarms.
    func resume() {
        drop.restart()
        loss.begin(now: ProcessInfo.processInfo.systemUptime)
        backoff.reset()
        arrivalRestarts.reset()
        meter.reset()
        lastHeard = Date()
        connect()
    }

    /// Stops for good, silent at once. Returns the source to leave, whose
    /// leaving takes a moment. The status is left as it was.
    func end() -> RoomSoundSource? {
        hasEnded = true
        let old = letGo()
        old?.silence()
        drop.reset()
        return old
    }

    private func letGo() -> RoomSoundSource? {
        generation += 1
        retryTask?.cancel()
        retryTask = nil
        let old = source
        source = nil
        status.isDirect = false
        status.loud = false
        status.talks = nil
        return old
    }

    // MARK: - Connection

    func connect() {
        guard !hasEnded, let host else { return }
        letGo()?.leave()
        let attempt = generation
        evidence.reset()
        _ = meter.takeLevel()
        status.state = [.stopped, .connecting, .paused].contains(status.state) ? .connecting : (host.isNetworkAvailable ? .reconnecting : .offline)
        evaluate()

        if let direct = host.direct(for: nurseryId) {
            name = name ?? direct.room.name
            status.nurseryId = direct.room.id
            status.nurseryName = name
            return play(makeHomeSource(direct, token: nil), attempt)
        }
        Task { @MainActor in
            let token: Token
            do {
                token = try await askForToken()
            } catch {
                if attempt == generation { scheduleRetry(reached: (error as? NoToken)?.isAnswer ?? true) }
                return
            }
            guard attempt == generation else { return }
            // Our server has just said that this app may stream directly.
            if let nursery = token.nursery, let direct = host.direct(for: nursery.id) {
                play(makeHomeSource(direct, token: token), attempt)
            } else {
                play(makeLiveKitSource(token), attempt)
            }
        }
    }

    private func play(_ next: RoomSoundSource, _ attempt: Int) {
        next.onEvent = { [weak self, weak next] event in
            guard let self, next != nil, next === self.source else { return }
            self.sourceReported(event)
        }
        source = next
        Task { @MainActor in
            do {
                try await next.join()
                guard attempt == generation else {
                    next.leave()
                    return
                }
                backoff.reset()
                status.state = .connected
                subscribe()
                evaluate()
            } catch {
                guard attempt == generation else { return }
                source = nil
                await next.leave().value
                scheduleRetry()
            }
        }
    }

    private struct Token {
        let token: String
        let wsUrl: String
        let nursery: TokenNursery?
    }

    /// Throws `NoToken` if there is none now, or none any more, which it has then seen to.
    private func askForToken() async throws -> Token {
        let attempt = generation
        let result = await confirmingRefusal { await account.mediaToken(for: nurseryId) }
        // A refusal counts even if a newer attempt has started: it must not
        // be hidden by that attempt.
        guard !hasEnded else { throw NoToken(isAnswer: true) }
        switch result {
        case .accessRemoved:
            host?.accessRemoved()
            throw NoToken(isAnswer: true)
        case let .nurseryRemoved(name):
            host?.nurseryRemoved(self, name: name)
            throw NoToken(isAnswer: true)
        case .retry:
            throw NoToken(isAnswer: true)
        case .unreachable:
            throw NoToken(isAnswer: false)
        case let .token(token, wsUrl, nursery, directInApp):
            guard attempt == generation else { throw NoToken(isAnswer: true) }
            if let nursery {
                name = nursery.isOnlyOne && !isAlongside ? nil : nursery.name
                status.nurseryId = nursery.id
                status.nurseryName = name
            }
            host?.directIs(on: directInApp, home: nurseryId == nil ? nursery.map { .init(id: $0.id, name: name) } : nil)
            return Token(token: token, wsUrl: wsUrl, nursery: nursery)
        }
    }

    private func makeLiveKitSource(_ token: Token) -> LiveKitSoundSource {
        LiveKitSoundSource(url: token.wsUrl, token: token.token, meter: meter)
    }

    /// `token`: one that is here already, for the first time that LiveKit is needed.
    private func makeHomeSource(_ direct: (room: DirectMemory.Home, with: DirectRoom, isAway: Bool), token: Token?) -> HomeSoundSource {
        var token = token
        return HomeSoundSource(
            nurseryId: direct.room.id, room: direct.with, meter: meter, liveKitNow: token != nil || direct.isAway,
            hooks: HomeSoundSource.Hooks(
                makeLiveKit: { [weak self] in
                    // It lets one connection in; the next needs a new one.
                    guard let self else { throw NoToken(isAnswer: true) }
                    if let first = token {
                        token = nil
                        return self.makeLiveKitSource(first)
                    }
                    return self.makeLiveKitSource(try await self.askForToken())
                },
                isDecodingExpected: { [weak self] in self?.host?.isDecodingExpected ?? false },
                playing: { [weak self] path in
                    self?.status.isDirect = path == .direct
                    self?.host?.played(directly: path == .direct)
                },
                switchedOff: { [weak self] in self?.host?.directIs(on: false, home: nil) },
                foundNursery: { [weak self] in self?.host?.foundNursery(host: $0, port: $1) }
            )
        )
    }

    private func sourceReported(_ event: SoundSourceEvent) {
        switch event {
        case .connected:
            status.state = .connected
            evaluate()
        case .reconnecting:
            status.state = host?.isNetworkAvailable == false ? .offline : .reconnecting
            evaluate()
        case .lost:
            // A fresh token decides what this was: a new room, or "access removed".
            source = nil
            scheduleRetry()
        case .changed:
            subscribe()
            evaluate()
        }
    }

    /// `reached`: our server answered.
    private func scheduleRetry(reached: Bool = true) {
        guard !hasEnded, let host, host.isRunning else { return }
        status.state = host.isNetworkAvailable ? .reconnecting : .offline
        evaluate()
        let delay = backoff.nextDelay(reached: reached)
        retryTask?.cancel()
        retryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.connect()
        }
    }

    func networkChanged(available: Bool, regained: Bool) {
        if status.state == .reconnecting || status.state == .offline {
            status.state = available ? .reconnecting : .offline
        }
        // Back online: try now instead of waiting out the backoff.
        if regained, retryTask != nil {
            backoff.reset()
            connect()
        }
    }

    /// Perhaps on the home Wi-Fi now, or no longer.
    func networkMoved() { source?.networkChanged() }

    /// The audio engine that plays what comes straight from the iPad.
    var directEngine: (isNeeded: Bool, isRunning: Bool) { (source as? HomeSoundSource)?.directEngine ?? (false, false) }

    /// A new connection to where nothing comes from.
    func rejoin() { if source?.rejoin() != true { connect() } }

    // MARK: - Nursery audio

    private func subscribe() {
        guard let source, source.reading.nurseryPresent else { return }
        source.subscribe()
        applyVolume()
    }

    /// A subscription that failed is asked for again; after three tries the
    /// room is rejoined.
    private func retryFailedSubscriptions() {
        guard status.state == .connected, let source else { return }
        let reading = source.reading
        guard reading.nurseryPresent else { return }
        guard reading.hasUnsubscribed else {
            subscribeFailures = 0
            return
        }
        guard Date().timeIntervalSince(lastSubscribeAttempt) > 5 else { return }
        lastSubscribeAttempt = Date()
        subscribeFailures += 1
        if subscribeFailures > 3 {
            subscribeFailures = 0
            rejoin()
            return
        }
        source.resubscribe()
    }

    /// `meterChange`: called for the meter's queued onChange, which this
    /// consumes, so the next change can queue another.
    private func applyVolume(meterChange: Bool = false) {
        let gain = meter.takeGain(consumingChange: meterChange)
        source?.play(gain: gain, muted: status.muted || isHushed)
    }

    private func lookAtTalk(now: TimeInterval) {
        cover.look(status.state == .connected ? source?.reading.talk ?? .nobody : .nobody, now: now)
        status.talks = !cover.isTalkedTo ? nil : isHushed || now - lastHush < Self.ownTalkEnds ? .you : .someone
    }

    /// Looks at what has arrived since the last tick, whether or not the parent
    /// chose to hear this room.
    private func recordSound() {
        let level = meter.takeLevel()
        guard status.state == .connected, let source else { return }
        let reading = source.reading
        guard reading.nurseryPresent else { return }
        let now = ProcessInfo.processInfo.systemUptime
        lookAtTalk(now: now)
        evidence.record(received: reading.received, level: level, cover: cover, now: now)
        // The level comes only through the meter, so a track that somehow lost it
        // must not read as a dead microphone. Adding it twice does nothing.
        if level == nil { source.reattachMeter() }
    }

    /// Healthy means the nursery's sound is arriving from a live microphone and
    /// being played (`ListeningSnapshot`). A publication or a subscription alone
    /// is not enough: either can be there while nothing is heard.
    private func evaluate() {
        guard let host else { return }
        let now = ProcessInfo.processInfo.systemUptime
        lookAtTalk(now: now)
        var snapshot: ListeningSnapshot?
        if status.state == .connected, let reading = source?.reading, reading.nurseryPresent {
            snapshot = ListeningSnapshot(
                connected: true,
                microphonePublished: reading.microphonePublished,
                microphoneSubscribed: reading.microphoneSubscribed,
                microphoneMuted: reading.microphoneMuted,
                soundArriving: evidence.isArriving(now: now),
                microphoneAlive: evidence.isMicrophoneAlive(now: now),
                playoutRunning: source?.isPlaying ?? host.isPlayoutRunning,
                interrupted: host.isInterrupted
            )
        }
        missingSince = status.state == .connected && snapshot?.microphonePublished != true ? missingSince ?? now : nil
        // While a parent talks to the room, what arrives neither ends nor starts a loss.
        let isHeld = cover.holds(isArriving: snapshot != nil && evidence.isArriving(now: now))
        let present = snapshot?.isHearingNursery ?? false && !(isHeld && drop.isAlerting)
        status.nurseryPresent = present
        // During a call nothing is heard, so it doesn't count as having been.
        let heard = present && !host.isInterrupted
        if heard {
            lastHeard = Date()
            host.remember(nurseryId)
            if let nurseryId = status.nurseryId { host.remember(nurseryId) }
        }
        if var sound = status.sound {
            sound.isHeard = heard
            // Nor can its microphone be judged then.
            sound.isMicrophoneSilent = snapshot != nil && !host.isInterrupted && evidence.isMicrophoneSilent(now: now)
            if heard { sound.wasHeardBefore = true }
            status.sound = sound
        }
        guard host.isRunning else { return }
        if !drop.isArmed {
            loss.begin(now: now)
        } else if host.isInterrupted || isHeld {
            loss.hold(now: now)
        } else {
            loss.look(sound: heard ? evidence.lastLiveSound : nil, now: now)
        }
        if snapshot?.expectsSound == true { drop.arm() }
        if isHeld { return drop.hold(now: now) }
        // A call doesn't end a loss, so the ring goes on right after it.
        if host.isInterrupted, drop.isAlerting, snapshot?.provesSound != true { return }
        switch drop.update(healthy: present, now: now) {
        case .alarmStarted:
            // Says which part failed, for a parent reporting a false alarm.
            let which = isAlongside ? "room \(nurseryId ?? "home"), " : ""
            log.notice("Drop alarm: \(which, privacy: .public)\(snapshot.map { String(describing: $0) } ?? "not connected to the nursery", privacy: .public)")
            setAlerting(true)
            host.alarmStarted(in: self, cause: .of(
                networkGoneFor: host.networkGoneSince.map { -$0.timeIntervalSinceNow },
                soundGoneFor: -lastHeard.timeIntervalSinceNow,
                missingFor: missingSince.map { now - $0 },
                nurseryCutOff: source?.reading.isCutOff == true,
                evidence: evidence, snapshot: snapshot, now: now
            ))
        case .alarmCleared:
            setAlerting(false)
            host.alarmCleared(in: self)
        case nil:
            break
        }
    }

    /// Its sound has been gone long enough to ring, if the parent wants that.
    var isRingDue: Bool { drop.isAlerting && loss.isRingDue(now: ProcessInfo.processInfo.systemUptime) }

    /// A call ends: iOS may have stopped the app during it, so the last look can be long ago.
    func holdLoss() { loss.hold(now: ProcessInfo.processInfo.systemUptime) }

    func setRinging(_ ringing: Bool) { status.ringing = ringing }

    /// In one change, so the app never hears one half without the other.
    private func setAlerting(_ alerting: Bool) {
        var next = status
        next.alerting = alerting
        if !alerting { next.ringing = false }
        next.sound?.lostSince = alerting ? lastHeard : nil
        if alerting { next.loud = false }
        status = next
    }

    /// How loud it is just now, for the page's level. Nil while nothing of it
    /// plays here, whatever the reason.
    var level: Double? {
        guard !status.muted, !isHushed, status.nurseryPresent, host?.isInterrupted == false else { return nil }
        return meter.currentPeak()
    }

    // MARK: - Once a second

    func look() {
        retryFailedSubscriptions()
        recordSound()
        evaluate()
        // After the alarm has had its say.
        lookForLoud()
    }

    /// Only of a room that is heard, muted here or not, and not counted as lost.
    private func lookForLoud() {
        guard loud != nil, let host else { return }
        let room = LoudWatch.Room(isPresent: status.nurseryPresent, isLost: status.alerting, isInCall: host.isInterrupted, isShown: host.isShown, isCovered: cover.isCovered)
        let alert = loud?.look(meter.takeMoments(), in: room, now: ProcessInfo.processInfo.systemUptime)
        status.loud = loud?.isLoud == true
        if let alert { host.isLoud(self, alert) }
    }

    /// The nursery's microphone is subscribed, so LiveKit's audio engine has reason to run.
    var needsPlayout: Bool { status.state == .connected && !status.isDirect && source?.reading.microphoneSubscribed == true }

    /// Connected and subscribed, but nothing arrives: a fresh connection brings
    /// the sound back. The alarm goes on until it does.
    func rejoinIfNothingArrives(interrupted: Bool) {
        let now = ProcessInfo.processInfo.systemUptime
        let expected = !interrupted && status.state == .connected && source?.reading.canArrive == true
        guard arrivalRestarts.update(expected: expected, running: evidence.isArriving(now: now), now: now) else { return }
        log.notice("Rejoining: subscribed, but no audio arrives")
        rejoin()
    }

    func askAgainIfNurseryIsAbsent() {
        guard absence.update(
            connected: status.state == .connected, nurseryInRoom: source?.reading.nurseryPresent == true,
            now: ProcessInfo.processInfo.systemUptime
        ) else { return }
        rejoin()
    }
}

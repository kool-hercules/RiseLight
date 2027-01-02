import Foundation
import MonitorCore
import os

private let log = Logger(subsystem: "com.riselight.app", category: "monitor")

/// What this phone keeps about streaming directly from one room, from one
/// connection to the next.
@MainActor
final class DirectRoom {
    let identity: DirectIdentity
    var trust = DirectTrust()
    init(identity: DirectIdentity) { self.identity = identity }
}

/// Our server gave no media token.
struct NoToken: Error {
    /// False if it didn't answer at all: most likely there is no reception.
    let isAnswer: Bool
}

/// Our server says that this family has no LiveKit.
struct NoLiveKit: Error {}

/// A room's sound straight from the iPad while that works, through LiveKit while
/// it doesn't. The room sees one source either way, and its alarm goes by what
/// arrives over whichever plays. `HomePath` decides; this does it.
@MainActor
final class HomeSoundSource: RoomSoundSource {
    struct Hooks {
        /// Asks for a token and makes a source from it, not yet joined. Throws `NoToken`
        /// if that failed; the room has then dealt with a refusal itself. Throws `NoLiveKit`
        /// if this family has none.
        let makeLiveKit: () async throws -> LiveKitSoundSource
        /// False while a call, or what follows it, keeps anything from being decoded.
        let isDecodingExpected: () -> Bool
        let playing: (HomePath.Path) -> Void
        let switchedOff: () -> Void
        /// This source has ended.
        let outOfReach: (HomePath.OutOfReach) -> Void
        let foundNursery: (_ host: String, _ port: UInt16) -> Void
    }

    var onEvent: ((SoundSourceEvent) -> Void)?

    private static let lookEvery: TimeInterval = 0.25
    /// The audio engine asks for sound a hundred times a second, whatever arrives.
    private static let stalledAfter: TimeInterval = 2

    private let nurseryId: String
    private let room: DirectRoom
    private let meter: BoostMeter
    private let hooks: Hooks
    private let isLiveKitWantedNow: Bool
    private let homeOnlyAt: TimeInterval?
    private let playedBefore: Bool
    private let localNetwork: HomePath.LocalNetwork
    private var path: HomePath
    private let line: DirectLine
    private var link: DirectLink?
    private var liveKit: LiveKitSoundSource?
    /// Raised for each time LiveKit is joined or left.
    private var liveKitAttempt = 0
    private var leaving: [Task<Void, Never>] = []
    private var timer: DispatchSourceTimer?
    private var isCounting = false
    private var counts: DirectLink.Counts?
    private var lastPackets = -TimeInterval.infinity
    private var lastPulled = -TimeInterval.infinity
    private var hasLeft = false
    private var joining: CheckedContinuation<Void, Never>?
    private var gain: Double = 1
    private var isMuted = false

    init(nurseryId: String, room: DirectRoom, meter: BoostMeter, liveKitNow: Bool, homeOnlyAt: TimeInterval?, playedBefore: Bool, localNetwork: HomePath.LocalNetwork, hooks: Hooks) {
        self.nurseryId = nurseryId
        self.room = room
        self.meter = meter
        self.hooks = hooks
        isLiveKitWantedNow = liveKitNow
        self.homeOnlyAt = homeOnlyAt
        self.playedBefore = playedBefore
        self.localNetwork = localNetwork
        path = HomePath(trust: room.trust)
        line = DirectLine(ticket: { [identity = room.identity] in await identity.ticket() })
        line.onMessage = { [weak self] message in
            guard let self else { return }
            if case let .presence(nursery, direct) = message { self.take { $0.presence(nursery: nursery, direct: direct, now: $1) } }
            self.link?.heard(message)
        }
        line.isHomeOnly = { [weak self] in self?.path.isHomeOnly == true }
        line.onAccessChanged = { room.identity.outdated() }
        line.onOff = { [weak self] in self?.switchOff() }
    }

    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    /// Finished once either path plays, which it goes on trying for by itself.
    func join() async throws {
        // Its ticket brings the grant the link needs.
        line.open()
        take { $0.start(liveKitNow: self.isLiveKitWantedNow, homeOnlyAt: self.homeOnlyAt, playedBefore: self.playedBefore, localNetwork: self.localNetwork, now: $1) }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + Self.lookEvery, repeating: Self.lookEvery, leeway: .milliseconds(20))
        timer.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.look() } }
        timer.resume()
        self.timer = timer
        guard path.playing == nil, !hasLeft else { return }
        await withCheckedContinuation { joining = $0 }
    }

    func leave() -> Task<Void, Never> {
        if !hasLeft {
            hasLeft = true
            timer?.cancel()
            room.trust = path.trust
            link?.close()
            link = nil
            line.close()
            leaveLiveKit()
            joined()
        }
        let leaving = leaving
        return Task { for each in leaving { await each.value } }
    }

    private func joined() {
        joining?.resume()
        joining = nil
    }

    // MARK: - What the room asks

    /// Direct plays, so nothing of LiveKit's says anything about this room.
    var isDirect: Bool { path.playing == .direct }

    var reading: SoundReading {
        switch path.playing {
        case .liveKit: return liveKit?.reading ?? SoundReading()
        case .direct:
            return SoundReading(
                nurseryPresent: !path.isNurseryGone, microphonePublished: true, microphoneSubscribed: true,
                // Moving to the other path is what helps, which this does by itself.
                canArrive: false,
                talk: link?.talk ?? .nobody,
                received: link.flatMap { link in counts.map { ["direct-\(link.session)": $0.bytes] } } ?? [:]
            )
        case nil: return SoundReading()
        }
    }

    var isPlaying: Bool? { isDirect ? now - lastPulled <= Self.stalledAfter : nil }

    var directEngine: (isNeeded: Bool, isRunning: Bool) {
        (now - lastPackets <= Self.stalledAfter, now - lastPulled <= Self.stalledAfter)
    }

    func play(gain: Double, muted: Bool) {
        self.gain = gain
        isMuted = muted
        apply()
    }

    private func apply() {
        link?.play(volume: isDirect ? (isMuted ? 0 : gain) : nil)
        if path.playing == .liveKit { liveKit?.play(gain: gain, muted: isMuted) } else { liveKit?.silence() }
    }

    func silence() {
        link?.play(volume: nil)
        liveKit?.silence()
    }

    func subscribe() { liveKit?.subscribe() }
    func resubscribe() { if !isDirect { liveKit?.resubscribe() } }
    func reattachMeter() { if isDirect { link?.reattachMeter() } else { liveKit?.reattachMeter() } }

    func rejoin() -> Bool {
        take { $0.rejoinLiveKit(now: $1) }
        return true
    }

    func networkChanged() {
        line.networkChanged()
        take { $0.networkChanged(now: $1) }
    }
    func localNetworkIs(_ answer: HomePath.LocalNetwork) { take { $0.localNetworkIs(answer, now: $1) } }

    /// Our server says so, with a ticket or a media token.
    func switchOff() {
        guard !hasLeft else { return }
        link?.close()
        link = nil
        take { $0.linkEnded(.off, now: $1) }
        hooks.switchedOff()
    }

    // MARK: - Doing what was decided

    private func take(_ decide: (inout HomePath, TimeInterval) -> [HomePath.Action]) {
        guard !hasLeft else { return }
        for action in decide(&path, now) { perform(action) }
        room.trust = path.trust
    }

    private func perform(_ action: HomePath.Action) {
        guard !hasLeft else { return }
        switch action {
        case .openDirect: openLink()
        case .closeDirect:
            link?.close()
            link = nil
            counts = nil
        case .joinLiveKit: joinLiveKit()
        case .leaveLiveKit: leaveLiveKit()
        case .callNursery: line.send(DirectMessage.needLiveKit)
        case .checkLine: line.check()
        case let .play(path):
            apply()
            hooks.playing(path)
            onEvent?(.changed)
        case .moving:
            // Says which part failed: the network, or the audio engine.
            if isDirect {
                let (packets, pulled) = (now - lastPackets, now - lastPulled)
                log.notice("Direct sound stopped: last packet \(packets, format: .fixed(precision: 1), privacy: .public) s ago, last played \(pulled, format: .fixed(precision: 1), privacy: .public) s ago, connected \(self.link != nil, privacy: .public)")
            }
            onEvent?(.reconnecting)
        case .settled:
            // Perhaps over a new connection.
            apply()
            joined()
            onEvent?(.connected)
        case let .outOfReach(why): hooks.outOfReach(why)
        }
    }

    private func openLink() {
        counts = nil
        isCounting = false
        let link = DirectLink(nurseryId: nurseryId, line: line, identity: room.identity, meter: meter)
        self.link = link
        link.onReady = { [weak self] in self?.apply() }
        link.onAddress = hooks.foundNursery
        link.onTalk = { [weak self, weak link] in
            guard let self, link != nil, self.link === link, self.isDirect else { return }
            self.onEvent?(.changed)
        }
        link.onEnd = { [weak self, weak link] why in
            guard let self, link != nil, self.link === link else { return }
            self.link = nil
            self.counts = nil
            if why == .grantRefused { self.room.identity.outdated() }
            if why == .off { return self.switchOff() }
            let end: HomePath.LinkEnd
            switch why {
            case .oldNursery: end = .oldNursery
            case .unreachable: end = .unreachable
            case .full: end = .full
            default: end = .failed
            }
            self.take { $0.linkEnded(end, now: $1) }
        }
    }

    private func joinLiveKit() {
        liveKitAttempt += 1
        let attempt = liveKitAttempt
        // If our server then gives no answer, this tells whether it is the reception.
        line.probe()
        Task { [weak self] in
            guard let self else { return }
            let next: LiveKitSoundSource
            do {
                next = try await self.hooks.makeLiveKit()
            } catch {
                guard attempt == self.liveKitAttempt else { return }
                if error is NoLiveKit { return self.take { $0.liveKitIsNotThere(now: $1) } }
                let reached = (error as? NoToken)?.isAnswer ?? true
                return self.take { $0.liveKitFailed(reached: reached, networkWorks: self.line.didAnswerProbe, now: $1) }
            }
            guard attempt == self.liveKitAttempt, !self.hasLeft else { return }
            self.liveKit = next
            next.onEvent = { [weak self, weak next] event in
                guard let self, next != nil, self.liveKit === next else { return }
                self.liveKitReported(event)
            }
            do {
                try await next.join()
                guard attempt == self.liveKitAttempt else {
                    self.leaving.append(next.leave())
                    return
                }
                next.subscribe()
                self.apply()
                self.take { $0.liveKitJoined(now: $1) }
            } catch {
                self.leaving.append(next.leave())
                guard attempt == self.liveKitAttempt else { return }
                self.liveKit = nil
                self.take { $0.liveKitFailed(now: $1) }
            }
        }
    }

    private func leaveLiveKit() {
        liveKitAttempt += 1
        guard let old = liveKit else { return }
        liveKit = nil
        old.silence()
        leaving = [old.leave()]
    }

    private func liveKitReported(_ event: SoundSourceEvent) {
        switch event {
        case .reconnecting: if path.playing == .liveKit { onEvent?(.reconnecting) }
        case .connected:
            // It moved to another network, perhaps the home one.
            networkChanged()
            if path.playing == .liveKit, !path.isMoving { onEvent?(.connected) }
        case .lost: take { $0.liveKitLost(now: $1) }
        case .changed:
            liveKit?.subscribe()
            apply()
            if path.playing == .liveKit { onEvent?(.changed) }
        }
    }

    // MARK: - Four times a second

    private func look() {
        // No answer by now is no reason not to look at the clock.
        guard let link, !isCounting else { return decide(nil) }
        isCounting = true
        link.count { [weak self, weak link] counts in
            guard let self else { return }
            self.isCounting = false
            guard let link, self.link === link else { return self.decide(nil) }
            if let counts {
                if counts.packets > self.counts?.packets ?? 0 { self.lastPackets = self.now }
                if counts.pulled > self.counts?.pulled ?? 0 { self.lastPulled = self.now }
                self.counts = counts
            }
            self.decide(counts)
        }
    }

    private func decide(_ counts: DirectLink.Counts?) {
        let totals = counts.map { SoundArrival.Totals(packets: $0.packets, samples: hooks.isDecodingExpected() ? $0.samples : nil) }
        let received = liveKit?.reading.received.values.reduce(0, +)
        take { $0.look(direct: totals, liveKit: received, isLineOpen: self.line.isOpen, now: $1) }
    }
}

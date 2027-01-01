import Foundation

/// Decides how a room's sound gets here: from the iPad directly while that works,
/// through LiveKit while it doesn't. LiveKit is joined only when direct fails, and
/// left again once direct has proved itself. The rules of
/// utils/direct/homeSource.ts, without the doing: it is told what happened and
/// answers with what to do, in order. Times are seconds from any steady clock.
public struct HomePath {
    public enum Path: String { case direct, liveKit }

    public enum Action: Equatable {
        case openDirect, closeDirect
        /// Ask for a token and join. Answered by `liveKitJoined` or `liveKitFailed`.
        case joinLiveKit
        case leaveLiveKit
        /// Call the iPad to LiveKit through the connection service.
        case callNursery
        /// The network may have changed: see that the line to the service still works.
        case checkLine
        /// This one is heard from now on, and the other isn't.
        case play(Path)
        /// The sound has stopped and is being moved to the other path.
        case moving
        /// It plays, for the first time or again.
        case settled
    }

    /// How long direct may take to bring sound before LiveKit is asked as well.
    static let directFirst: TimeInterval = 2.5
    /// The old path keeps going this long after a move, in case the new one stops at once.
    static let overlap: TimeInterval = 1
    /// A direct connection with no sound for this long is replaced.
    static let replaceAfter: TimeInterval = 4
    /// Unless nothing can replace it: without internet, wait for the Wi-Fi to return.
    static let giveUpAfter: TimeInterval = 30
    /// How long a direct connection may take to come about.
    public static let linkLimit: TimeInterval = 8
    /// How long LiveKit may be joined without sound before the move counts as over.
    static let silentLiveKit: TimeInterval = 5
    static let callAgain: TimeInterval = 5
    static let firstRetry: TimeInterval = 2
    /// Doubling, so a phone away from home soon stops trying. Any sign of another
    /// network tries at once.
    static let longestRetry: TimeInterval = 30 * 60
    /// While our server answers; without reception the waits are shorter (`ReconnectBackoff`).
    /// Both unlike homeSource.ts, which waits up to a minute: a locked phone has nobody to try again.
    static let longestLiveKitRetry: TimeInterval = 30
    static let goodLiveKit: TimeInterval = 30
    /// Hints that the network is back come in bunches.
    static let hurryEvery: TimeInterval = 2
    /// Looked at four times a second.
    static let directStale: TimeInterval = 1
    /// LiveKit counts once a second.
    static let liveKitStale: TimeInterval = 2.5

    public private(set) var playing: Path?
    public private(set) var isMoving = false
    public private(set) var trust: DirectTrust
    public var isLiveKitInUse: Bool { liveKit != .left }

    private enum LiveKit { case left, joining, joined }
    private var liveKit = LiveKit.left
    private var isLiveKitWanted = false
    private var liveKitSince: TimeInterval = 0
    private var liveKitArrival = SoundArrival(stale: HomePath.liveKitStale)
    private var liveKitBackoff = ReconnectBackoff(maximum: HomePath.longestLiveKitRetry)
    /// All of them in a row, whatever the reason, for the calls to the iPad: those go through
    /// another service, which may well work while our server doesn't answer.
    private var liveKitFailures = 0
    private var liveKitAt: TimeInterval = 0
    /// LiveKit ended, and a new connection to it replaces the one that plays.
    private var isRejoining = false

    private var isLinkOpen = false
    private var linkSince: TimeInterval = 0
    private var arrival = SoundArrival(stale: HomePath.directStale)
    private var retryIn = HomePath.firstRetry
    private var retryAt: TimeInterval = 0
    private var isOff = false
    /// When the iPad showed that it can't send sound and picture apart. Asking
    /// again only ends the picture, whatever else hints that direct may work.
    private var oldNurseryAt = -TimeInterval.infinity
    private var isNurseryReady = true

    private var startedAt: TimeInterval = 0
    private var leaveOtherAt: TimeInterval?
    private var calledAt = -TimeInterval.infinity
    private var hurriedAt = -TimeInterval.infinity
    private var actions: [Action] = []

    public init(trust: DirectTrust = DirectTrust()) { self.trust = trust }

    private mutating func answer(_ work: (inout HomePath) -> Void) -> [Action] {
        work(&self)
        defer { actions = [] }
        return actions
    }

    /// `liveKitNow`: join LiveKit at once instead of giving direct a moment first.
    public mutating func start(liveKitNow: Bool, now: TimeInterval) -> [Action] {
        answer {
            $0.startedAt = now
            $0.openLink(now)
            if liveKitNow { $0.needLiveKit(now) }
        }
    }

    // MARK: - Direct

    public enum LinkEnd {
        case failed
        /// Our server says that direct streaming is switched off: not tried again.
        case off
        /// This iPad's page is from before the iPhone app could stream directly.
        case oldNursery
    }

    /// The link ended by itself.
    public mutating func linkEnded(_ why: LinkEnd, now: TimeInterval) -> [Action] {
        answer {
            if why == .off { $0.isOff = true }
            guard $0.isLinkOpen else { return }
            if why == .oldNursery { $0.oldNurseryAt = now }
            $0.forgetLink()
            $0.retryAt = now + $0.retryIn
            $0.retryIn = min(Self.longestRetry, $0.retryIn * 2)
            if $0.playing == .direct { $0.directStopped(now) }
            // Not worth waiting any longer for the first sound.
            if $0.playing != .liveKit { $0.needLiveKit(now) }
        }
    }

    private mutating func openLink(_ now: TimeInterval) {
        guard !isOff, !isLinkOpen, now - oldNurseryAt >= Self.longestRetry else { return }
        isLinkOpen = true
        linkSince = now
        actions.append(.openDirect)
    }

    private mutating func forgetLink() {
        isLinkOpen = false
        arrival = SoundArrival(stale: Self.directStale)
    }

    private mutating func closeLink() {
        guard isLinkOpen else { return }
        forgetLink()
        actions.append(.closeDirect)
    }

    private mutating func directStopped(_ now: TimeInterval) {
        guard !isMoving else { return }
        trust.failed()
        isMoving = true
        liveKitAt = 0
        forgetLiveKitFailures()
        actions += [.moving, .checkLine]
        needLiveKit(now)
    }

    // MARK: - Hints

    /// Another network, the internet back, or the app opened: try both paths now
    /// instead of sitting out a wait.
    public mutating func networkChanged(now: TimeInterval) -> [Action] {
        answer {
            $0.retryIn = Self.firstRetry
            $0.hurry(now)
        }
    }

    private mutating func hurry(_ now: TimeInterval) {
        guard now - hurriedAt >= Self.hurryEvery else { return }
        hurriedAt = now
        actions.append(.checkLine)
        liveKitAt = 0
        forgetLiveKitFailures()
        guard !arrival.isFresh(now: now) else { return }
        // One just begun may be about to work. An older one belongs to the network before.
        if isLinkOpen, now - linkSince > Self.hurryEvery { closeLink() }
        retryAt = now
        openLink(now)
    }

    /// The service says whether the iPad can stream directly now.
    public mutating func presence(direct: Bool, now: TimeInterval) -> [Action] {
        answer {
            let before = $0.isNurseryReady
            $0.isNurseryReady = direct
            // Also the first word on a new line to the service: with the old one
            // gone no offer arrived, so a long wait since then means nothing.
            if direct, !before || $0.playing == .liveKit {
                $0.retryIn = Self.firstRetry
                $0.hurry(now)
            } else if !direct, $0.playing == nil {
                $0.needLiveKit(now)
            }
        }
    }

    // MARK: - LiveKit

    private mutating func needLiveKit(_ now: TimeInterval) {
        isLiveKitWanted = true
        if liveKit != .joined, now - calledAt >= Self.callAgain * pow(2, Double(min(liveKitFailures, 6))) {
            calledAt = now
            actions.append(.callNursery)
        }
        guard liveKit == .left, now >= liveKitAt else { return }
        liveKit = .joining
        actions.append(.joinLiveKit)
    }

    private mutating func closeLiveKit() {
        isLiveKitWanted = false
        guard liveKit != .left else { return }
        liveKit = .left
        liveKitArrival = SoundArrival(stale: Self.liveKitStale)
        actions.append(.leaveLiveKit)
    }

    private mutating func liveKitWaits(_ now: TimeInterval, reached: Bool = true, networkWorks: Bool = false) {
        liveKitFailures += 1
        liveKitAt = now + liveKitBackoff.nextDelay(reached: reached, networkWorks: networkWorks)
    }

    private mutating func forgetLiveKitFailures() {
        liveKitFailures = 0
        liveKitBackoff.reset()
    }

    public mutating func liveKitJoined(now: TimeInterval) -> [Action] {
        answer {
            guard $0.liveKit == .joining else { return }
            $0.liveKit = .joined
            $0.liveKitSince = now
            // The internet works, so the service may too, and with it direct.
            $0.actions.append(.checkLine)
            $0.retryAt = min($0.retryAt, now + Self.firstRetry)
            // As with LiveKit alone, joined is joined: the iPad may be off.
            if $0.playing == nil { $0.play(.liveKit, now) }
        }
    }

    /// No token, or it could not be joined. `reached`: our server answered.
    /// `networkWorks`: the connection service did, when this try began.
    public mutating func liveKitFailed(reached: Bool = true, networkWorks: Bool = false, now: TimeInterval) -> [Action] {
        answer {
            guard $0.liveKit == .joining else { return }
            $0.liveKit = .left
            $0.liveKitWaits(now, reached: reached, networkWorks: networkWorks)
        }
    }

    /// It ended for good, and not because it was left.
    public mutating func liveKitLost(now: TimeInterval) -> [Action] {
        answer { $0.replaceLiveKit(now) }
    }

    /// Joined, yet nothing comes: a new connection may bring it. Nothing happens
    /// unless LiveKit is what plays.
    public mutating func rejoinLiveKit(now: TimeInterval) -> [Action] {
        answer {
            guard $0.playing == .liveKit, $0.liveKit == .joined else { return }
            $0.replaceLiveKit(now)
            guard $0.playing == .liveKit else { return }
            $0.liveKitAt = now
            $0.needLiveKit(now)
        }
    }

    private mutating func replaceLiveKit(_ now: TimeInterval) {
        guard liveKit != .left else { return }
        // Joining only to be lost again must not turn into a stream of new tokens.
        if liveKit == .joined, now - liveKitSince >= Self.goodLiveKit { forgetLiveKitFailures() }
        liveKitWaits(now)
        closeLiveKit()
        guard playing == .liveKit else {
            isLiveKitWanted = isMoving || playing == nil
            return
        }
        if arrival.isFresh(now: now) { return play(.direct, now) }
        isRejoining = true
        isLiveKitWanted = true
        guard !isMoving else { return }
        isMoving = true
        actions.append(.moving)
    }

    // MARK: - Four times a second

    private mutating func play(_ path: Path, _ now: TimeInterval) {
        // Also of a path that LiveKit was still trying to get back by itself, which
        // the room was told and this wasn't.
        let isOther = playing != path
        if isOther { actions.append(.play(path)) }
        playing = path
        isRejoining = false
        leaveOtherAt = now + Self.overlap
        if path == .direct { trust.started(now: now) }
        guard isMoving || isOther else { return }
        isMoving = false
        actions.append(.settled)
    }

    /// Did sound really arrive, and is this still the path to play?
    /// - Parameters:
    ///   - direct: what the direct connection has counted; nil if it didn't say.
    ///   - liveKit: the same for LiveKit, in bytes.
    ///   - isLineOpen: the connection service can be reached.
    public mutating func look(direct: SoundArrival.Totals?, liveKit bytes: UInt64?, isLineOpen: Bool, now: TimeInterval) -> [Action] {
        answer {
            if $0.isLinkOpen { $0.arrival.record(direct, now: now) }
            if $0.liveKit == .joined { $0.liveKitArrival.record(bytes.map { .init(packets: $0, samples: nil) }, now: now) }
            $0.decide(isLineOpen: isLineOpen, now)
        }
    }

    private mutating func decide(isLineOpen: Bool, _ now: TimeInterval) {
        let isDirectFresh = arrival.isFresh(now: now)
        let isLiveKitFresh = liveKitArrival.isFresh(now: now)
        let hasWaited = liveKit == .joined && now - liveKitSince >= Self.silentLiveKit
        if isDirectFresh, arrival.steady(now: now) >= trust.hold {
            if playing != .direct || isMoving {
                play(.direct, now)
            } else if isLiveKitWanted, leaveOtherAt == nil {
                leaveOtherAt = now + Self.overlap
            }
            retryIn = Self.firstRetry
            trust.settle(now: now)
        } else if playing == .direct {
            if !isDirectFresh {
                directStopped(now)
            } else if isMoving, !isLiveKitFresh {
                // Back before LiveKit was there. LiveKit still comes, and stays
                // ready until direct has been steady for a while.
                isMoving = false
                actions.append(.settled)
            }
            // With nothing from LiveKit either, the move is over all the same: the
            // room's own checks then say what is missing.
            if isMoving, isLiveKitFresh || (hasWaited && !isDirectFresh) { play(.liveKit, now) }
        } else if isDirectFresh, !isLiveKitFresh {
            // Not trusted yet, but better than silence.
            play(.direct, now)
        }

        // LiveKit is joined and brings nothing, so direct is all there is: once it has
        // been back, the next gap starts with a short wait again, trusted or not.
        if isDirectFresh, hasWaited, !isLiveKitFresh { retryIn = Self.firstRetry }

        if isRejoining, playing == .liveKit, liveKit == .joined, isLiveKitFresh || hasWaited { play(.liveKit, now) }

        if let leaveAt = leaveOtherAt, now >= leaveAt {
            leaveOtherAt = nil
            // Direct that isn't trusted yet plays only because LiveKit is silent. Left
            // now, LiveKit would need a new token at every gap.
            if playing == .direct, !isMoving, arrival.steady(now: now) >= trust.hold { closeLiveKit() }
        }
        if playing == nil, now - startedAt >= Self.directFirst { needLiveKit(now) }
        if isLiveKitWanted { needLiveKit(now) }

        guard isLinkOpen else {
            if now >= retryAt { openLink(now) }
            return
        }
        let quiet = now - max(linkSince, arrival.last ?? 0)
        let wasHeard = arrival.last != nil
        let limit = !wasHeard ? Self.linkLimit + Self.replaceAfter
            : liveKit == .joined || isLineOpen ? Self.replaceAfter : Self.giveUpAfter
        guard quiet > limit else { return }
        closeLink()
        // One that did work: with nothing else playing, don't wait to try another.
        retryAt = wasHeard && liveKit != .joined ? now : now + retryIn
        retryIn = min(Self.longestRetry, retryIn * 2)
    }
}

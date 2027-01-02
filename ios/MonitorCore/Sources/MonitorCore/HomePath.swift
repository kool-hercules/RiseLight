import Foundation

/// Decides how a room's sound gets here: from the iPad directly while that works,
/// through LiveKit while it doesn't. LiveKit is joined only when direct fails, and
/// left again once direct has proved itself. The rules of
/// utils/direct/homeSource.ts, without the doing: it is told what happened and
/// answers with what to do, in order. Times are seconds from any steady clock.
///
/// Some families have no LiveKit (`isHomeOnly`). `joinLiveKit` then only asks our
/// server now and then whether that has changed, and direct goes on being tried.
/// A phone that never got to the room is told so, and stops. One that did, and
/// lost it, never stops: that is a lost room, whatever the reason.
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
        /// It plays, for the first time or again. Without LiveKit also: nothing does, and
        /// the iPad is why. The room's own checks then say what is missing.
        case settled
        /// Without LiveKit: the iPad is there, and this phone never got to it. The last one.
        case outOfReach(OutOfReach)
    }

    public enum OutOfReach: String {
        /// Most likely on another network.
        case away
        /// Two phones watch the room already.
        case full
        /// iOS keeps the app from the home network.
        case notAllowed
    }

    /// What iOS says about the home network, which it asks the parent about.
    public enum LocalNetwork { case allowed, asking, denied }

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
    /// Without LiveKit there is nothing else to play meanwhile. It asks nothing of our server.
    static let longestHomeRetry: TimeInterval = 60
    /// So many tries in a row that the iPad answered, without a way between the two.
    static let awayAfter = 2
    /// A family that had no LiveKit may have been given it since. Asked when it is
    /// missed, at most this often, and then at the next of the moments when our
    /// server's database is awake anyway (utils/sharedMinute.ts). Nothing waits for it.
    static let askAgain: TimeInterval = 5 * 60
    /// Half a minute after each quarter of an hour.
    public static func untilSharedMoment(_ date: Date = Date()) -> TimeInterval {
        let quarter: TimeInterval = 15 * 60
        return quarter - (date.timeIntervalSince1970 - 30).truncatingRemainder(dividingBy: quarter)
    }
    private let untilShared: () -> TimeInterval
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

    /// This family has no LiveKit, as our server last said.
    public private(set) var isHomeOnly = false
    /// When it said so.
    private var homeOnlyAt = -TimeInterval.infinity
    private var wasHeard = false
    private var missed = 0
    /// Nil: not known.
    private var isNurseryHere: Bool?
    private var localNetwork = LocalNetwork.allowed
    /// The iPad is known to be gone, which is why nothing plays. The room was told.
    public private(set) var isNurseryGone = false
    private var hasSettled = false
    private var hasEnded = false

    private var startedAt: TimeInterval = 0
    private var leaveOtherAt: TimeInterval?
    private var calledAt = -TimeInterval.infinity
    private var hurriedAt = -TimeInterval.infinity
    private var actions: [Action] = []

    public init(trust: DirectTrust = DirectTrust(), untilShared: @escaping () -> TimeInterval = { HomePath.untilSharedMoment() }) {
        self.trust = trust
        self.untilShared = untilShared
    }

    private mutating func answer(_ work: (inout HomePath) -> Void) -> [Action] {
        guard !hasEnded else { return [] }
        work(&self)
        defer { actions = [] }
        return actions
    }

    /// `liveKitNow`: join LiveKit at once instead of giving direct a moment first.
    /// `homeOnlyAt`: when our server last said that this family has no LiveKit,
    /// -infinity for some earlier launch, nil where it has. `playedBefore`: this room
    /// was heard already, so from here on it can only be lost. `localNetwork`: what iOS last
    /// said, which is asked again with the iPad's next address.
    public mutating func start(liveKitNow: Bool, homeOnlyAt: TimeInterval? = nil, playedBefore: Bool = false, localNetwork: LocalNetwork = .allowed, now: TimeInterval) -> [Action] {
        answer {
            $0.localNetwork = localNetwork
            $0.startedAt = now
            $0.wasHeard = playedBefore
            if let homeOnlyAt {
                $0.isHomeOnly = true
                $0.homeOnlyAt = homeOnlyAt
                $0.tryLiveKitSoon()
            }
            $0.openLink(now)
            if liveKitNow { $0.needLiveKit(now) }
        }
    }

    // MARK: - Direct

    public enum LinkEnd {
        case failed
        /// The iPad answered, and no connection came of it.
        case unreachable
        /// The iPad streams to as many phones as it can.
        case full
        /// Our server says that direct streaming is switched off: not tried again.
        case off
        /// This iPad's page is from before the iPhone app could stream directly.
        case oldNursery
    }

    /// The link ended by itself.
    public mutating func linkEnded(_ why: LinkEnd, now: TimeInterval) -> [Action] {
        answer {
            if why == .off {
                $0.isOff = true
                // Then it may have LiveKit again: our server knows.
                if $0.isHomeOnly {
                    $0.isHomeOnly = false
                    $0.tryLiveKitSoon()
                }
            }
            guard $0.isLinkOpen else { return }
            if why == .oldNursery { $0.oldNurseryAt = now }
            $0.forgetLink()
            $0.waitToRetry(from: now + min($0.retryIn, $0.longestWait))
            if $0.isHomeOnly {
                if why == .unreachable {
                    // While iOS asks, no try can work.
                    if $0.localNetwork != .asking { $0.missed += 1 }
                } else if why != .full {
                    $0.missed = 0
                }
                if !$0.wasHeard, $0.isNurseryHere == true {
                    if why == .full { return $0.end(.full) }
                    if $0.missed >= Self.awayAfter { return $0.end($0.localNetwork == .denied ? .notAllowed : .away) }
                }
                // The iPad has nothing to answer with, or says why not.
                if why != .unreachable { $0.settle() }
            }
            if $0.playing == .direct { $0.directStopped(now) }
            // Not worth waiting any longer for the first sound.
            if $0.playing != .liveKit { $0.needLiveKit(now) }
        }
    }

    private var longestWait: TimeInterval { isHomeOnly ? Self.longestHomeRetry : Self.longestRetry }

    private mutating func waitToRetry(from: TimeInterval) {
        retryAt = from
        retryIn = min(longestWait, retryIn * 2)
    }

    private mutating func end(_ why: OutOfReach) {
        hasEnded = true
        actions.append(.outOfReach(why))
    }

    /// Nothing plays, and that is all there is to say for now.
    private mutating func settle() {
        guard playing == nil, !hasSettled else { return }
        hasSettled = true
        actions.append(.settled)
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
        guard !isMoving, !isNurseryGone else { return }
        trust.failed()
        isMoving = true
        tryLiveKitSoon()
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
        tryLiveKitSoon()
        guard !arrival.isFresh(now: now) else { return }
        // One just begun may be about to work. An older one belongs to the network before.
        if isLinkOpen, now - linkSince > Self.hurryEvery { closeLink() }
        retryAt = now
        openLink(now)
    }

    /// The service says whether the iPad can stream directly now.
    public mutating func presence(nursery: Bool? = nil, direct: Bool, now: TimeInterval) -> [Action] {
        answer {
            let before = $0.isNurseryReady
            $0.isNurseryReady = direct
            $0.isNurseryHere = nursery
            if $0.isHomeOnly, !$0.wasHeard, nursery == true, $0.missed >= Self.awayAfter { return $0.end($0.localNetwork == .denied ? .notAllowed : .away) }
            // Also the first word on a new line to the service: with the old one
            // gone no offer arrived, so a long wait since then means nothing.
            if direct, !before || $0.playing == .liveKit {
                $0.retryIn = Self.firstRetry
                $0.hurry(now)
            } else if !direct, $0.playing == nil {
                $0.needLiveKit(now)
            } else if direct, $0.isHomeOnly, !$0.isLinkOpen {
                // Nothing else can play meanwhile.
                $0.retryAt = now
            }
        }
    }

    /// Matters only without LiveKit, which would play instead.
    public mutating func localNetworkIs(_ said: LocalNetwork, now: TimeInterval) -> [Action] {
        answer {
            let before = $0.localNetwork
            $0.localNetwork = said
            guard $0.isHomeOnly else { return }
            if said == .denied, !$0.wasHeard { return $0.end(.notAllowed) }
            guard said == .allowed, before != said else { return }
            $0.missed = 0
            $0.retryIn = Self.firstRetry
            $0.hurry(now)
        }
    }

    // MARK: - LiveKit

    private mutating func needLiveKit(_ now: TimeInterval) {
        isLiveKitWanted = true
        if !isHomeOnly, liveKit != .joined, now - calledAt >= Self.callAgain * pow(2, Double(min(liveKitFailures, 6))) {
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

    /// Any sign of change: it may be tried at once.
    private mutating func tryLiveKitSoon() {
        liveKitAt = isHomeOnly ? homeOnlyAt + Self.askAgain : 0
        forgetLiveKitFailures()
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
            $0.isHomeOnly = false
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

    /// Our server says that this family has none.
    public mutating func liveKitIsNotThere(now: TimeInterval) -> [Action] {
        answer {
            guard $0.liveKit == .joining else { return }
            $0.liveKit = .left
            // Neither, it says. Something is being changed there: ask again in a while.
            guard !$0.isOff else { return $0.liveKitWaits(now) }
            // An answer, and no failure: direct is all there is, and goes on being tried.
            $0.isHomeOnly = true
            $0.homeOnlyAt = now
            $0.liveKitAt = now + $0.untilShared()
            $0.forgetLiveKitFailures()
            $0.retryAt = min($0.retryAt, now + Self.longestHomeRetry)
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
        if path == .direct {
            trust.started(now: now)
            wasHeard = true
            missed = 0
            isNurseryGone = false
        }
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
        // The family may lose LiveKit while the phone is away: this room is lost then, too.
        if playing == .liveKit, isLiveKitFresh { wasHeard = true }
        if isDirectFresh || !isHomeOnly || !isLineOpen || isNurseryHere != false { isNurseryGone = false }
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
                // As with LiveKit, joined is joined: the iPad is off, and not this phone's connection.
                if isHomeOnly, isMoving, isLineOpen, isNurseryHere == false {
                    isMoving = false
                    isNurseryGone = true
                    actions.append(.settled)
                }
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
        if playing == nil, now - startedAt >= Self.directFirst {
            needLiveKit(now)
            // As with LiveKit, joined is joined: the iPad may be off.
            if isHomeOnly, isNurseryHere == false { settle() }
        }
        if isLiveKitWanted { needLiveKit(now) }

        guard isLinkOpen else {
            if now >= retryAt { openLink(now) }
            return
        }
        let quiet = now - max(linkSince, arrival.last ?? 0)
        let hasArrived = arrival.last != nil
        let limit = !hasArrived ? Self.linkLimit + Self.replaceAfter
            : liveKit == .joined || isLineOpen ? Self.replaceAfter : Self.giveUpAfter
        guard quiet > limit else { return }
        closeLink()
        // One that did work: with nothing else playing, don't wait to try another.
        waitToRetry(from: hasArrived && liveKit != .joined ? now : now + min(retryIn, longestWait))
    }
}

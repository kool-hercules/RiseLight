import XCTest
@testable import MonitorCore

/// A room at home: packets come over the paths that are up, a quarter of a second at a time.
private struct Home {
    var path: HomePath
    var now: TimeInterval = 100
    var directUp = true
    var liveKitUp = true
    /// Joined, but the iPad sends nothing there.
    var isLiveKitSilent = false
    /// How long either takes to come about.
    var directTakes: TimeInterval = 0.5
    var liveKitTakes: TimeInterval = 1.5
    var isLineOpen = true
    var isDecoding = true
    /// A link that brings nothing ends by itself, as the real one does.
    var linksGiveUp = false
    /// How long direct has been there without playing, in all, since it last did.
    private var unused: TimeInterval = 0
    private(set) var longestUnused: TimeInterval = 0

    var actions: [(at: TimeInterval, action: HomePath.Action)] = []
    private var directSince: TimeInterval?
    private var liveKitSince: TimeInterval?
    private var packets: UInt64 = 0
    private var samples: UInt64 = 0
    private var bytes: UInt64 = 0
    private var hasJoined = false

    init(trust: DirectTrust = DirectTrust()) { path = HomePath(trust: trust) }

    mutating func take(_ new: [HomePath.Action]) {
        for action in new {
            actions.append((now, action))
            switch action {
            case .openDirect: directSince = now; packets = 0; samples = 0
            case .closeDirect: directSince = nil
            case .joinLiveKit: liveKitSince = now; bytes = 0; hasJoined = false
            case .leaveLiveKit: liveKitSince = nil
            default: break
            }
        }
    }

    mutating func start(liveKitNow: Bool = false) { take(path.start(liveKitNow: liveKitNow, now: now)) }

    mutating func run(_ seconds: TimeInterval) {
        for _ in 0 ..< Int(seconds * 4) {
            now += 0.25
            if let since = liveKitSince, liveKitUp, path.isLiveKitInUse, now - since >= liveKitTakes {
                if !hasJoined { hasJoined = true; take(path.liveKitJoined(now: now)) }
                if !isLiveKitSilent { bytes += 100 }
            }
            if let since = directSince, directUp, now - since >= directTakes {
                packets += 12
                if isDecoding { samples += 12_000 }
            }
            if linksGiveUp, packets == 0, let since = directSince, now - since >= HomePath.linkLimit {
                directSince = nil
                take(path.linkEnded(.failed, now: now))
            }
            let hasLiveKit = hasJoined && path.isLiveKitInUse
            take(path.look(direct: directSince == nil ? nil : .init(packets: packets, samples: isDecoding ? samples : nil), liveKit: hasLiveKit ? bytes : nil, isLineOpen: isLineOpen, now: now))
            if path.playing == .direct { unused = 0 } else if directUp { unused += 0.25 }
            longestUnused = max(longestUnused, unused)
        }
    }

    /// Direct is gone for `off` and there for `on`, over and over.
    mutating func comeAndGo(on: TimeInterval, off: TimeInterval, lasting: TimeInterval) {
        linksGiveUp = true
        run(30)
        forget()
        let end = now + lasting
        while now < end {
            directUp = false
            run(off)
            directUp = true
            run(on)
        }
    }

    func times(_ action: HomePath.Action) -> Int { actions.filter { $0.action == action }.count }
    mutating func forget() {
        actions = []
        unused = 0
        longestUnused = 0
    }
}

final class HomePathTests: XCTestCase {
    func testPlaysDirectlyWithoutEverAskingForLiveKit() {
        var home = Home()
        home.start()
        home.run(8 * 60 * 60)
        XCTAssertEqual(home.actions.map(\.action), [.openDirect, .play(.direct), .settled])
    }

    func testAsksForLiveKitWhenDirectTakesTooLong() {
        var home = Home()
        home.directUp = false
        home.start()
        home.run(2)
        XCTAssertEqual(home.times(.joinLiveKit), 0)
        home.run(5)
        XCTAssertEqual(home.times(.callNursery), 1)
        XCTAssertEqual(home.times(.joinLiveKit), 1)
        XCTAssertEqual(home.path.playing, .liveKit)
        XCTAssertEqual(home.times(.settled), 1)
    }

    func testAwayFromHomeLiveKitComesAtOnce() {
        var home = Home()
        home.directUp = false
        home.start(liveKitNow: true)
        XCTAssertEqual(home.times(.joinLiveKit), 1)
    }

    func testMovesToLiveKitWhenDirectStopsAndBackOnceItIsSteady() {
        var home = Home()
        home.start()
        home.run(60)
        home.forget()
        home.directUp = false
        let lost = home.now
        home.run(10)
        XCTAssertEqual(home.path.playing, .liveKit)
        XCTAssertLessThanOrEqual(home.actions.first { $0.action == .moving }!.at - lost, 1.5)
        XCTAssertLessThanOrEqual(home.actions.first { $0.action == .play(.liveKit) }!.at - lost, 3.5)
        XCTAssertFalse(home.path.isMoving)

        home.forget()
        home.directUp = true
        let back = home.now
        home.run(60)
        XCTAssertEqual(home.path.playing, .direct)
        XCTAssertGreaterThanOrEqual(home.actions.first { $0.action == .play(.direct) }!.at - back, 5)
        XCTAssertFalse(home.path.isLiveKitInUse)
        XCTAssertEqual(home.times(.leaveLiveKit), 1)
        XCTAssertEqual(home.times(.moving), 0)
    }

    /// LiveKit may be reconnecting by itself just then, which the room shows until it hears otherwise.
    func testSaysThatItPlaysAfterEveryMove() {
        var home = Home()
        home.directUp = false
        home.start(liveKitNow: true)
        home.run(60)
        XCTAssertEqual(home.path.playing, .liveKit)
        home.forget()
        home.liveKitUp = false
        home.directUp = true
        home.take(home.path.networkChanged(now: home.now))
        home.run(2)
        XCTAssertEqual(home.path.playing, .direct)
        XCTAssertEqual(home.times(.moving), 0)
        XCTAssertEqual(home.times(.settled), 1)
    }

    func testAnEngineThatPlaysNothingMovesTheSoundToo() {
        var home = Home()
        home.start()
        home.run(30)
        home.isDecoding = false
        // Packets still count while a call stops all decoding.
        home.run(30)
        XCTAssertEqual(home.path.playing, .direct)
        // Not once decoding is expected again.
        var path = home.path
        var moved: [HomePath.Action] = []
        for step in 1 ... 8 {
            moved += path.look(direct: .init(packets: 1_000_000 + UInt64(step), samples: 5), liveKit: nil, isLineOpen: true, now: home.now + Double(step) / 4)
        }
        XCTAssertTrue(moved.contains(.moving))
    }

    func testAwayFromHomeItTriesLessAndLessUntilTheNetworkChanges() {
        var home = Home()
        home.directUp = false
        home.start(liveKitNow: true)
        home.run(8 * 60 * 60)
        XCTAssertLessThan(home.times(.openDirect), 30)
        XCTAssertEqual(home.times(.joinLiveKit), 1)
        home.forget()
        home.directUp = true
        home.take(home.path.networkChanged(now: home.now))
        XCTAssertEqual(home.times(.openDirect), 1)
        home.run(10)
        XCTAssertEqual(home.path.playing, .direct)
        XCTAssertFalse(home.path.isLiveKitInUse)
    }

    func testAnUnsteadyWiFiIsTrustedLessEachTime() {
        var home = Home()
        home.start()
        home.run(10)
        for _ in 0 ..< 4 {
            home.directUp = false
            home.run(20)
            home.directUp = true
            home.take(home.path.networkChanged(now: home.now))
            home.run(20)
        }
        XCTAssertGreaterThanOrEqual(home.path.trust.hold, 45)
        XCTAssertEqual(home.path.playing, .liveKit)
        home.run(15 * 60)
        XCTAssertEqual(home.path.playing, .direct)
        XCTAssertEqual(home.path.trust.hold, 0)
    }

    func testKeepsTryingBothWithoutAnyNetwork() {
        var home = Home()
        home.start()
        home.run(10)
        home.forget()
        home.directUp = false
        home.liveKitUp = false
        // Every attempt to join fails after a second.
        for _ in 0 ..< 600 {
            home.run(1)
            home.take(home.path.liveKitFailed(now: home.now))
        }
        XCTAssertTrue(home.path.isMoving)
        XCTAssertGreaterThan(home.times(.joinLiveKit), 5)
        XCTAssertLessThan(home.times(.joinLiveKit), 25)
        home.forget()
        home.directUp = true
        home.take(home.path.networkChanged(now: home.now))
        home.run(10)
        XCTAssertEqual(home.path.playing, .direct)
        XCTAssertFalse(home.path.isMoving)
    }

    func testALinkWaitsForTheWiFiWhileNothingCanReplaceIt() {
        var home = Home()
        home.start()
        home.run(10)
        home.forget()
        home.isLineOpen = false
        home.directUp = false
        home.liveKitUp = false
        home.run(20)
        XCTAssertEqual(home.times(.closeDirect), 0)
        home.directUp = true
        home.run(1)
        XCTAssertEqual(home.path.playing, .direct)
        XCTAssertFalse(home.path.isMoving)
    }

    func testSwitchedOffIsNeverTriedAgain() {
        var home = Home()
        home.directUp = false
        home.start()
        home.take(home.path.linkEnded(.off, now: home.now))
        XCTAssertEqual(home.times(.joinLiveKit), 1)
        home.run(3 * 60 * 60)
        home.take(home.path.networkChanged(now: home.now))
        XCTAssertEqual(home.times(.openDirect), 1)
        XCTAssertEqual(home.path.playing, .liveKit)
    }

    func testAnOldIPadPageIsAskedHalfHourly() {
        var home = Home()
        home.directUp = false
        home.start()
        home.take(home.path.linkEnded(.oldNursery, now: home.now))
        home.run(10 * 60)
        home.take(home.path.networkChanged(now: home.now))
        home.take(home.path.presence(direct: true, now: home.now))
        home.run(15 * 60)
        XCTAssertEqual(home.times(.openDirect), 1)
        home.run(6 * 60)
        XCTAssertGreaterThan(home.times(.openDirect), 1)
    }

    func testALostLiveKitIsJoinedAgainWithGrowingWaits() {
        var home = Home()
        home.directUp = false
        home.start(liveKitNow: true)
        home.run(5)
        home.forget()
        for _ in 0 ..< 100 {
            home.run(3)
            home.take(home.path.liveKitLost(now: home.now))
        }
        XCTAssertLessThan(home.times(.joinLiveKit), 15)
        home.run(120)
        XCTAssertEqual(home.path.playing, .liveKit)
        XCTAssertFalse(home.path.isMoving)
    }

    func testASilentLiveKitIsRejoinedWhereItPlays() {
        var home = Home()
        home.start()
        home.run(5)
        XCTAssertEqual(home.path.rejoinLiveKit(now: home.now), [])
        home.directUp = false
        home.run(20)
        home.forget()
        home.take(home.path.rejoinLiveKit(now: home.now))
        XCTAssertEqual(home.times(.leaveLiveKit), 1)
        XCTAssertEqual(home.times(.joinLiveKit), 1)
        home.run(10)
        XCTAssertFalse(home.path.isMoving)
    }

    func testASilentLiveKitIsKeptWhileDirectComesAndGoes() {
        for (on, off) in [(6.0, 2.0), (1.5, 1.5), (20, 3)] {
            var home = Home()
            home.isLiveKitSilent = true
            home.start()
            home.run(30)
            home.forget()
            let end = home.now + 60 * 60
            while home.now < end {
                home.directUp = false
                home.run(off)
                home.directUp = true
                home.run(on)
            }
            XCTAssertLessThan(home.times(.joinLiveKit), 10, "\(on) s on, \(off) s off")
            // Steady again, it is left, and direct is what plays.
            home.run(20 * 60)
            XCTAssertEqual(home.path.playing, .direct)
            XCTAssertFalse(home.path.isLiveKitInUse)
        }
    }

    func testDirectIsUsedSoonAfterEachReturnWhileLiveKitIsSilent() {
        for (on, off) in [(30.0, 10.0), (3, 10)] {
            var home = Home()
            home.isLiveKitSilent = true
            home.start()
            home.comeAndGo(on: on, off: off, lasting: 60 * 60)
            let what = "\(on) s on, \(off) s off: \(home.longestUnused) s unused, \(home.times(.joinLiveKit)) joins, \(home.times(.openDirect)) tries"
            XCTAssertLessThan(home.longestUnused, 5, what)
            XCTAssertLessThan(home.times(.joinLiveKit), 6, what)
            // A few tries for each gap, not a stream of them.
            XCTAssertLessThan(Double(home.times(.openDirect)), 2 * 60 * 60 / (on + off), what)
        }
    }

    func testAWorkingLiveKitIsKeptWhileDirectComesAndGoes() {
        var home = Home()
        home.start()
        home.comeAndGo(on: 30, off: 10, lasting: 60 * 60)
        XCTAssertLessThan(home.times(.joinLiveKit), 6)
        XCTAssertLessThan(home.times(.openDirect), 20)
        XCTAssertEqual(home.path.playing, .liveKit)
    }

    func testAnIPadThatCantStreamDirectlyIsNotWaitedFor() {
        var home = Home()
        home.directUp = false
        home.start()
        home.take(home.path.presence(direct: false, now: home.now))
        XCTAssertEqual(home.times(.joinLiveKit), 1)
    }
}

/// Away from home, where LiveKit alone plays. Without reception a try to join either
/// fails at once or hangs until its request runs out of time, and one that was begun
/// then never succeeds. Nothing tells the app that reception is back, unless a test does.
private struct Away {
    static let requestLimit: TimeInterval = 15

    var path = HomePath()
    var now: TimeInterval = 100
    var hasReception = true
    /// How long a try takes to fail without reception.
    var failsAfter: TimeInterval = Away.requestLimit
    var joinTakes: TimeInterval = 1.5
    /// Our server answers, but LiveKit can't be joined.
    var isLiveKitDown = false
    /// Our server takes requests and never answers; everything else works.
    var isServerHanging = false
    /// The connection service answered when the try began. Like the try itself, a probe
    /// sent without reception gets nowhere.
    private var didAnswerProbe = false
    var isAtHome = false
    private(set) var actions: [HomePath.Action] = []
    /// Tries that reached our server, each of which costs it a call.
    private(set) var tokens = 0
    private(set) var tries = 0
    var calls: Int { actions.filter { $0 == .callNursery }.count }
    private var joining: (since: TimeInterval, reached: Bool)?
    private var isJoined = false
    private var lostAt: TimeInterval?
    private var directSince: TimeInterval?
    private var bytes: UInt64 = 0
    private var packets: UInt64 = 0

    init() {
        take(path.start(liveKitNow: true, now: now))
        run(60)
    }

    var isHeard: Bool { !path.isMoving && (path.playing == .direct ? isAtHome : isJoined && hasReception) }

    mutating func take(_ new: [HomePath.Action]) {
        actions += new
        for action in new {
            switch action {
            case .joinLiveKit:
                tries += 1
                if hasReception { tokens += 1 }
                joining = (now, hasReception && !isServerHanging)
                didAnswerProbe = hasReception
            case .leaveLiveKit: (joining, isJoined, lostAt) = (nil, false, nil)
            case .openDirect: directSince = now; packets = 0
            case .closeDirect: directSince = nil
            default: break
            }
        }
    }

    mutating func run(_ seconds: TimeInterval) { for _ in 0 ..< Int(seconds * 4) { step() } }

    /// Seconds until it is heard, at most `limit`.
    mutating func untilHeard(limit: TimeInterval = 300) -> TimeInterval {
        let from = now
        while !isHeard, now - from < limit { step() }
        return now - from
    }

    private mutating func step() {
        now += 0.25
        if let (since, reached) = joining {
            if reached, hasReception, !isLiveKitDown, now - since >= joinTakes {
                (joining, isJoined, bytes) = (nil, true, 0)
                take(path.liveKitJoined(now: now))
            } else if now - since >= (reached ? joinTakes : failsAfter), !(reached && hasReception && !isLiveKitDown) {
                joining = nil
                take(path.liveKitFailed(reached: reached, networkWorks: didAnswerProbe, now: now))
            }
        }
        if isJoined, hasReception {
            bytes += 100
            lostAt = nil
        } else if isJoined {
            // LiveKit tries to resume for a while, then gives up.
            lostAt = lostAt ?? now
            if now - lostAt! >= 20 { take(path.liveKitLost(now: now)) }
        }
        if let directSince, isAtHome, now - directSince >= 0.5 { packets += 12 }
        take(path.look(
            direct: directSince == nil ? nil : .init(packets: packets, samples: packets * 1000),
            liveKit: isJoined ? bytes : nil, isLineOpen: hasReception, now: now
        ))
    }

    /// Without reception for so long.
    mutating func lose(for seconds: TimeInterval) {
        hasReception = false
        run(seconds)
        hasReception = true
    }
}

final class ReceptionTests: XCTestCase {
    /// iOS doesn't say when reception is back if the phone showed a network all along.
    func testTheSoundIsBackSoonAfterReceptionWithoutAHint() {
        for gone in [10.0, 60, 600] {
            for failsAfter in [0.5, Away.requestLimit] {
                // Whatever moment of the retries it falls on.
                for more in stride(from: 0, to: 24, by: 1.5) {
                    var phone = Away()
                    phone.failsAfter = failsAfter
                    phone.lose(for: gone + more)
                    let took = phone.untilHeard()
                    XCTAssertLessThanOrEqual(took, failsAfter + 5 + 2, "\(gone + more) s, failing after \(failsAfter) s")
                }
            }
        }
    }

    func testTheSoundIsBackAtOnceWhenIOSSaysSo() {
        for gone in [10.0, 60, 600] {
            var phone = Away()
            phone.failsAfter = 0.5
            phone.lose(for: gone)
            phone.take(phone.path.networkChanged(now: phone.now))
            // A try under way fails first, and the next one comes a second later.
            XCTAssertLessThanOrEqual(phone.untilHeard(), 3.5, "\(gone) s")
        }
    }

    func testTenMinutesWithoutReceptionAreFewTries() {
        var phone = Away()
        let before = phone.tries
        phone.lose(for: 600)
        XCTAssertLessThanOrEqual(phone.tries - before, 32)
        XCTAssertGreaterThan(phone.tries - before, 20)
    }

    func testReceptionThatFlapsAsksForFewTokensAndIsUsedWhenItStays() {
        for (on, off) in [(20.0, 20.0), (5, 5), (3, 25), (40, 90)] {
            for failsAfter in [0.5, Away.requestLimit] {
                var phone = Away()
                phone.failsAfter = failsAfter
                let before = phone.tokens
                for _ in 0 ..< Int(3600 / (on + off)) {
                    phone.lose(for: off)
                    phone.run(on)
                }
                let what = "\(on) s on, \(off) s off, failing after \(failsAfter) s"
                // One each time it comes back, or fewer.
                XCTAssertLessThanOrEqual(Double(phone.tokens - before), 3600 / (on + off) + 1, what)
                phone.lose(for: off)
                XCTAssertLessThanOrEqual(phone.untilHeard(), failsAfter + 5 + 2, what)
            }
        }
    }

    func testALiveKitThatIsDownIsLeftAloneMoreAndMore() {
        var phone = Away()
        phone.isLiveKitDown = true
        phone.take(phone.path.liveKitLost(now: phone.now))
        let before = phone.tokens
        phone.run(3600)
        XCTAssertLessThanOrEqual(phone.tokens - before, 125)
    }

    func testALiveKitThatWasDownIsHeardWithinHalfAMinute() {
        // Whatever moment of the retries it comes back at.
        for more in stride(from: 0, to: 62, by: 2.0) {
            var phone = Away()
            phone.isLiveKitDown = true
            phone.take(phone.path.liveKitLost(now: phone.now))
            phone.run(600 + more)
            phone.isLiveKitDown = false
            XCTAssertLessThanOrEqual(phone.untilHeard(), 30 + 2, "\(600 + more) s")
        }
    }

    /// Our server answers nothing for an hour, while the connection service works.
    func testAServerThatHangsGetsFewRequestsAndTheIPadFewCalls() {
        for failsAfter in [0.5, Away.requestLimit] {
            var phone = Away()
            phone.failsAfter = failsAfter
            phone.isServerHanging = true
            phone.take(phone.path.liveKitLost(now: phone.now))
            let before = (tries: phone.tries, calls: phone.calls)
            phone.run(3600)
            XCTAssertLessThanOrEqual(phone.calls - before.calls, 20, "failing after \(failsAfter) s")
            XCTAssertLessThanOrEqual(phone.tries - before.tries, failsAfter == Away.requestLimit ? 160 : 410)
        }
    }

    /// The service may be reached all the same, only too slowly to tell.
    func testAnHourWithoutAnyAnswerIsFewCallsToTheIPad() {
        var phone = Away()
        let before = phone.calls
        phone.lose(for: 3600)
        XCTAssertLessThanOrEqual(phone.calls - before, 20)
    }

    /// iOS may not let the app run for a while with the phone locked.
    func testAPhoneThatSleptTriesAsSoonAsItRunsAgain() {
        var phone = Away()
        phone.failsAfter = 0.5
        phone.hasReception = false
        phone.run(120)
        phone.now += 300
        phone.hasReception = true
        // At once, or a short wait after a try that was under way when it fell asleep.
        XCTAssertLessThanOrEqual(phone.untilHeard(), 5 + 2)
    }

    func testBackOnTheHomeWiFiDuringARetryItPlaysDirectly() {
        for more in stride(from: 0, to: 24, by: 1.5) {
            var phone = Away()
            phone.lose(for: 600 + more)
            phone.isAtHome = true
            phone.take(phone.path.networkChanged(now: phone.now))
            XCTAssertLessThanOrEqual(phone.untilHeard(), 3)
            phone.run(60)
            XCTAssertEqual(phone.path.playing, .direct)
            XCTAssertFalse(phone.path.isLiveKitInUse)
            let tries = phone.tries
            phone.run(3600)
            XCTAssertEqual(phone.tries, tries)
        }
    }
}

/// A family without LiveKit: the same rules as tests/homeSource.test.ts.
final class HomeOnlyPathTests: XCTestCase {
    private var path = HomePath()
    private var now: TimeInterval = 100
    private var actions: [HomePath.Action] = []
    private var isLinkOpen = false
    private var packets: UInt64 = 0
    private var hasSound = false
    private var opened = 0

    override func setUp() {
        // The clock here starts at the full hour.
        path = HomePath(untilShared: { [unowned self] in HomePath.untilSharedMoment(Date(timeIntervalSince1970: now)) })
        now = 100
        actions = []
        isLinkOpen = false
        packets = 0
        hasSound = false
        opened = 0
    }

    private func take(_ new: [HomePath.Action]) {
        for action in new {
            actions.append(action)
            if action == .openDirect { isLinkOpen = true; opened += 1 }
            if action == .closeDirect { isLinkOpen = false }
            // Our server still says so.
            if action == .joinLiveKit { take(path.liveKitIsNotThere(now: now)) }
        }
    }

    private func start(homeOnlyAt: TimeInterval = 100, playedBefore: Bool = false, localNetwork: HomePath.LocalNetwork = .allowed) {
        take(path.start(liveKitNow: false, homeOnlyAt: homeOnlyAt, playedBefore: playedBefore, localNetwork: localNetwork, now: now))
    }

    /// Each try ends like this, a second after it began.
    private func run(_ seconds: Int, ending why: HomePath.LinkEnd? = nil) {
        for _ in 0 ..< seconds {
            if let why, isLinkOpen, !hasSound {
                isLinkOpen = false
                take(path.linkEnded(why, now: now))
            }
            for _ in 0 ..< 4 {
                now += 0.25
                if hasSound, isLinkOpen { packets += 12 }
                take(path.look(direct: isLinkOpen ? .init(packets: packets, samples: packets * 1000) : nil, liveKit: nil, isLineOpen: true, now: now))
            }
        }
    }

    private var reached: [HomePath.OutOfReach] {
        actions.compactMap { if case let .outOfReach(why) = $0 { return why } else { return nil } }
    }

    func testPlaysAllNightWithoutEverCallingForLiveKit() {
        hasSound = true
        start()
        run(3 * 60 * 60)
        XCTAssertEqual(path.playing, .direct)
        XCTAssertFalse(actions.contains(.callNursery))
        XCTAssertFalse(actions.contains(.joinLiveKit))
    }

    func testIsOutOfReachAfterTwoTriesThatTheIPadAnswered() {
        start()
        take(path.presence(nursery: true, direct: true, now: now))
        run(20, ending: .unreachable)
        XCTAssertEqual(reached, [.away])
        let tries = opened
        run(600, ending: .unreachable)
        XCTAssertEqual(opened, tries)
        XCTAssertEqual(reached, [.away])
    }

    func testIsOutOfReachOnceItHearsThatTheIPadIsThere() {
        start()
        run(20, ending: .unreachable)
        XCTAssertEqual(reached, [])
        take(path.presence(nursery: true, direct: true, now: now))
        XCTAssertEqual(reached, [.away])
    }

    func testSaysThatTheIPadIsFull() {
        start()
        take(path.presence(nursery: true, direct: true, now: now))
        run(3, ending: .full)
        XCTAssertEqual(reached, [.full])
    }

    /// Settled: connected with no nursery, which the drop alarm then goes by.
    func testNeverBlamesTheWiFiForTheIPad() {
        for why in [HomePath.LinkEnd.failed, .oldNursery] {
            setUp()
            start()
            take(path.presence(nursery: true, direct: true, now: now))
            run(900, ending: why)
            XCTAssertEqual(reached, [])
            XCTAssertEqual(actions.filter { $0 == .settled }.count, 1)
        }
        setUp()
        start()
        take(path.presence(nursery: false, direct: false, now: now))
        run(900, ending: .failed)
        XCTAssertEqual(reached, [])
        XCTAssertTrue(actions.contains(.settled))
    }

    func testARoomThatPlayedIsLostAndNeverOutOfReach() {
        for before in [false, true] {
            setUp()
            hasSound = !before
            start(playedBefore: before)
            take(path.presence(nursery: true, direct: true, now: now))
            if !before {
                run(10)
                hasSound = false
                run(2)
                XCTAssertEqual(actions.filter { $0 == .moving }.count, 1)
            }
            let (from, asked) = (opened, actions.count)
            run(60 * 60, ending: .unreachable)
            XCTAssertEqual(reached, [])
            XCTAssertGreaterThanOrEqual(opened - from, 50)
            XCTAssertLessThanOrEqual(actions.dropFirst(asked).filter { $0 == .joinLiveKit }.count, 5)
            XCTAssertFalse(actions.contains(.callNursery))
            hasSound = true
            run(70)
            XCTAssertEqual(path.playing, .direct)
            XCTAssertFalse(path.isMoving)
        }
    }

    /// The family lost LiveKit while the phone was away.
    func testARoomHeardOverLiveKitIsLostAndNeverOutOfReach() {
        for hasSound in [true, false] {
            var path = HomePath()
            var said = path.start(liveKitNow: true, now: 0)
            said += path.presence(nursery: true, direct: true, now: 0)
            said += path.liveKitJoined(now: 1)
            for tick in 1 ... 20 {
                said += path.look(direct: nil, liveKit: hasSound ? UInt64(tick * 100) : 0, isLineOpen: true, now: 1 + Double(tick) / 4)
            }
            said += path.liveKitLost(now: 10)
            var now: TimeInterval = 10
            while now < 400 {
                now += 1
                let new = path.look(direct: nil, liveKit: nil, isLineOpen: true, now: now)
                said += new
                if new.contains(.joinLiveKit) { said += path.liveKitIsNotThere(now: now) }
                if new.contains(.openDirect) || now == 11 { said += path.linkEnded(.unreachable, now: now) }
            }
            XCTAssertTrue(path.isHomeOnly)
            XCTAssertEqual(said.contains(.outOfReach(.away)), !hasSound)
        }
    }

    /// Settled, as with LiveKit: this phone is connected, and the nursery is missing.
    func testALostRoomWhoseIPadIsOffIsNotThisPhonesConnection() {
        hasSound = true
        start()
        take(path.presence(nursery: true, direct: true, now: now))
        run(10)
        hasSound = false
        run(5, ending: .unreachable)
        XCTAssertTrue(path.isMoving)
        XCTAssertFalse(path.isNurseryGone)
        take(path.presence(nursery: false, direct: false, now: now))
        let before = actions.count
        run(600, ending: .failed)
        XCTAssertTrue(path.isNurseryGone)
        XCTAssertFalse(path.isMoving)
        // Once, and not again at every try.
        XCTAssertEqual(actions.dropFirst(before).filter { $0 == .settled || $0 == .moving }, [.settled])
        take(path.presence(nursery: true, direct: true, now: now))
        run(2, ending: .unreachable)
        XCTAssertTrue(path.isMoving)
        hasSound = true
        run(3)
        XCTAssertEqual(path.playing, .direct)
        XCTAssertFalse(path.isMoving || path.isNurseryGone)
    }

    func testWaitsForTheParentsAnswerAboutTheHomeNetwork() {
        start()
        take(path.presence(nursery: true, direct: true, now: now))
        take(path.localNetworkIs(.asking, now: now))
        run(120, ending: .unreachable)
        XCTAssertEqual(reached, [])
        let tries = opened
        take(path.localNetworkIs(.allowed, now: now))
        hasSound = true
        run(3)
        XCTAssertEqual(opened, tries + 1)
        XCTAssertEqual(path.playing, .direct)
    }

    func testSaysThatItMayNotUseTheHomeNetwork() {
        start()
        take(path.presence(nursery: true, direct: true, now: now))
        take(path.localNetworkIs(.asking, now: now))
        run(20, ending: .unreachable)
        take(path.localNetworkIs(.denied, now: now))
        XCTAssertEqual(reached, [.notAllowed])

        // A room that was heard is lost, whatever the reason.
        setUp()
        hasSound = true
        start()
        run(10)
        hasSound = false
        take(path.localNetworkIs(.denied, now: now))
        run(600, ending: .unreachable)
        XCTAssertEqual(reached, [])
    }

    /// A room that connects again, or a second one, while iOS's question is on the screen.
    func testAConnectionBegunWhileIOSAsksWaitsForTheAnswer() {
        for answer in [HomePath.LocalNetwork.allowed, .denied] {
            setUp()
            start(localNetwork: .asking)
            take(path.presence(nursery: true, direct: true, now: now))
            run(120, ending: .unreachable)
            XCTAssertEqual(reached, [])
            take(path.localNetworkIs(answer, now: now))
            XCTAssertEqual(reached, answer == .denied ? [.notAllowed] : [])
        }
    }

    /// The last answer may be out of date, so it only counts once iOS gives it again.
    func testAConnectionBegunAfterANoHearsItAgain() {
        for answer in [HomePath.LocalNetwork.allowed, .denied] {
            setUp()
            start(localNetwork: .denied)
            run(2)
            XCTAssertEqual(reached, [])
            take(path.localNetworkIs(answer, now: now))
            XCTAssertEqual(reached, answer == .denied ? [.notAllowed] : [])
        }
    }

    /// An approved family whose direct streaming is switched off: nothing about LiveKit's own timing changes.
    func testSwitchingDirectOffLeavesLiveKitsTimingAlone() {
        var path = HomePath()
        _ = path.start(liveKitNow: true, now: 0)
        _ = path.liveKitFailed(now: 1)
        _ = path.look(direct: nil, liveKit: nil, isLineOpen: true, now: 1.25)
        let (before, after) = (path, path)
        var (plain, off) = (before, after)
        _ = off.linkEnded(.off, now: 1.5)
        for quarter in 7 ... 400 {
            let now = Double(quarter) / 4
            let joins = { (said: [HomePath.Action]) in said.contains(.joinLiveKit) }
            let asked = joins(plain.look(direct: nil, liveKit: nil, isLineOpen: true, now: now))
            XCTAssertEqual(joins(off.look(direct: nil, liveKit: nil, isLineOpen: true, now: now)), asked)
            if asked {
                _ = plain.liveKitFailed(now: now)
                _ = off.liveKitFailed(now: now)
            }
        }
    }

    func testAsksOurServerAtTheSharedMomentWhenTheIPadIsOff() {
        start(homeOnlyAt: -.infinity)
        take(path.presence(nursery: false, direct: false, now: now))
        run(5, ending: .failed)
        XCTAssertEqual(actions.filter { $0 == .joinLiveKit }.count, 1)
        var asked: [Int] = []
        for _ in 0 ..< 60 * 60 {
            let before = actions.count
            run(1, ending: .failed)
            if actions.dropFirst(before).contains(.joinLiveKit) { asked.append(Int(now)) }
        }
        XCTAssertEqual(asked.count, 4)
        for at in asked { XCTAssertLessThanOrEqual(abs(at % 900 - 30), 1) }
    }

    func testAsksOnceWhetherWhatWasSaidAtAnEarlierLaunchStillHolds() {
        start(homeOnlyAt: -.infinity)
        run(60, ending: .unreachable)
        XCTAssertEqual(actions.filter { $0 == .joinLiveKit }.count, 1)
        XCTAssertTrue(path.isHomeOnly)
    }

    func testMovesToLiveKitOnceTheFamilyHasIt() {
        var path = HomePath()
        _ = path.start(liveKitNow: false, homeOnlyAt: -.infinity, now: 0)
        XCTAssertTrue(path.linkEnded(.unreachable, now: 1).contains(.joinLiveKit))
        XCTAssertTrue(path.liveKitJoined(now: 2).contains(.play(.liveKit)))
        XCTAssertFalse(path.isHomeOnly)
    }

    func testReadsOurServersAnswer() {
        let answer = { (more: String) in MediaTokenResult(status: 200, body: Data(#"{"homeOnly":true,"role":"owner","nursery":{"id":"m","displayName":"Maya"},"nurseryCount":1,"direct":true\#(more)}"#.utf8), expecting: "m") }
        XCTAssertEqual(answer(#","directInApp":true"#), .homeOnly(nursery: .init(id: "m", name: "Maya", isOnlyOne: true), directInApp: true))
        XCTAssertEqual(answer(""), .homeOnly(nursery: .init(id: "m", name: "Maya", isOnlyOne: true), directInApp: false))
        XCTAssertEqual(MediaTokenResult(status: 200, body: Data(#"{"homeOnly":true}"#.utf8)), .retry)
        XCTAssertEqual(MediaTokenResult(status: 426, body: Data()), .retry)
    }

    func testRemembersItWithoutLosingWhatOlderBuildsStored() {
        let old = Data(#"{"deviceId":"phone","home":{"id":"m"},"isAway":true}"#.utf8)
        let memory = DirectMemory(stored: old, deviceId: "phone")
        XCTAssertEqual(memory?.isAway, true)
        XCTAssertNil(memory?.isHomeOnly)
        var next = memory
        next?.isHomeOnly = true
        XCTAssertEqual(DirectMemory(stored: next?.data, deviceId: "phone")?.isHomeOnly, true)
    }

    func testSaysItInPlainWords() {
        XCTAssertEqual(MonitorAlertText.outOfReach(room: nil, .away).title, "Can’t reach the iPad in the nursery")
        XCTAssertEqual(MonitorAlertText.outOfReach(room: "Maya", .away).title, "Can’t reach the iPad in Maya")
        XCTAssertTrue(MonitorAlertText.outOfReach(room: "Maya", .notAllowed).body.contains("Turn on Local Network"))
        for why in [HomePath.OutOfReach.away, .full, .notAllowed] {
            XCTAssertTrue(MonitorAlertText.outOfReach(room: "Maya", why).body.contains("not listening"))
        }
    }
}

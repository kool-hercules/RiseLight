import XCTest
@testable import MonitorCore

/// One room on a phone, a second at a time, put together as RoomMonitor does.
private struct Ear {
    var cover = TalkCover()
    var evidence = SoundEvidence()
    var loss = SoundLoss()
    let drop = DropAlertTimer(threshold: 30)
    var bytes: UInt64 = 0
    var second = 0
    var isHeard = false
    var warnedAt: Int?
    var clearedAt: Int?
    var rangAt: Int?

    init() { loss.begin(now: 0) }

    /// `level`: what is decoded; nil: nothing arrives.
    /// `talk`: what the iPad says.
    mutating func hear(_ seconds: Int, _ level: Double?, talk: NurseryTalk = .nobody) {
        for _ in 0 ..< seconds {
            second += 1
            let now = TimeInterval(second)
            if level != nil { bytes += 1_000 }
            cover.look(talk, now: now)
            evidence.record(received: ["a": bytes], level: level, cover: cover, now: now)
            let snapshot = ListeningSnapshot(
                connected: true, microphonePublished: true, microphoneSubscribed: true, microphoneMuted: false,
                soundArriving: evidence.isArriving(now: now), microphoneAlive: evidence.isMicrophoneAlive(now: now),
                playoutRunning: true, interrupted: false
            )
            let isHeld = cover.holds(isArriving: evidence.isArriving(now: now))
            isHeard = snapshot.isHearingNursery && !(isHeld && drop.isAlerting)
            if isHeld { loss.hold(now: now) } else { loss.look(sound: isHeard ? evidence.lastLiveSound : nil, now: now) }
            if snapshot.expectsSound { drop.arm() }
            if isHeld {
                drop.hold(now: now)
            } else {
                switch drop.update(healthy: isHeard, now: now) {
                case .alarmStarted: warnedAt = warnedAt ?? second
                case .alarmCleared: clearedAt = second
                case nil: break
                }
            }
            if rangAt == nil, drop.isAlerting, loss.isRingDue(now: now) { rangAt = second }
        }
    }
}

final class TalkCoverTests: XCTestCase {
    private let room = 0.01
    private let hiss = 4e-4
    private let dead = 0.0
    private var ear = Ear()

    override func setUp() { ear = Ear() }

    func testCoversFromTheWordUntilAMomentAfterIt() {
        var cover = TalkCover()
        cover.look(.nobody, now: 1)
        XCTAssertFalse(cover.isCovered)
        cover.look(.unknown, now: 2)
        XCTAssertTrue(cover.isCovered && cover.isTalkedTo)
        XCTAssertFalse(cover.isVouchedFor)
        cover.look(.alive, now: 3)
        XCTAssertTrue(cover.isVouchedFor)
        XCTAssertFalse(cover.holds(isArriving: false))
        cover.look(.nobody, now: 4)
        XCTAssertTrue(cover.isCovered && cover.isVouchedFor)
        XCTAssertFalse(cover.isTalkedTo)
        cover.look(.nobody, now: 5.5)
        XCTAssertFalse(cover.isCovered || cover.isVouchedFor)
    }

    func testAnIPadThatLostCountDoesNotHideItsRoom() {
        ear.hear(60, room)
        ear.hear(70, hiss, talk: .alive)
        XCTAssertNil(ear.warnedAt)
        // Whatever it goes on sending.
        ear.hear(60, hiss, talk: .alive)
        XCTAssertFalse(ear.cover.isTalkedTo || ear.cover.isVouchedFor)
        XCTAssertNotNil(ear.warnedAt)
    }

    /// A dead microphone: the warning and the ring come when they would without the talk.
    func testATalkNeverTakesAWarningBackNorDelaysTheRing() {
        func lost(talk: Bool) -> Ear {
            var ear = Ear()
            ear.hear(60, room)
            ear.hear(50, dead)
            ear.hear(15, talk ? hiss : dead, talk: talk ? .unknown : .nobody)
            ear.hear(200, dead)
            return ear
        }
        let (without, with) = (lost(talk: false), lost(talk: true))
        XCTAssertEqual(without.rangAt, 180)
        XCTAssertEqual(with.warnedAt, without.warnedAt)
        XCTAssertEqual(with.rangAt, without.rangAt)
        XCTAssertNil(with.clearedAt)
    }

    func testARoomThatIsHeardStaysSo() {
        ear.hear(60, room)
        ear.hear(60, hiss, talk: .alive)
        XCTAssertTrue(ear.isHeard)
        ear.hear(60, room)
        XCTAssertTrue(ear.isHeard)
        XCTAssertNil(ear.warnedAt)
    }

    /// What it sounds like says nothing, and the iPad needs a moment to hear its microphone.
    func testSilenceInPlaceOfAWorkingMicrophoneIsNoLossEither() {
        ear.hear(60, room)
        ear.hear(2, dead, talk: .unknown)
        ear.hear(58, dead, talk: .alive)
        XCTAssertTrue(ear.isHeard)
        ear.hear(60, room)
        XCTAssertNil(ear.warnedAt)
    }

    /// Dead at 100 seconds, and the iPad knows two seconds later. `talks`: from and until when.
    private func dies(_ talks: [Range<Int>]) -> Ear {
        var ear = Ear()
        for second in 0 ..< 400 {
            let talk = talks.contains { $0.contains(second) }
            ear.hear(1, talk ? hiss : second < 100 ? room : dead, talk: !talk ? .nobody : second < 102 ? .alive : .unknown)
        }
        return ear
    }

    func testAMicrophoneThatDiesAroundATalkIsToldNoLater() {
        let without = dies([])
        XCTAssertEqual(without.warnedAt, 141)
        XCTAssertEqual(without.rangAt, 220)
        for talks in [[103 ..< 163], [99 ..< 159], (0 ..< 15).map { 95 + $0 * 23 ..< 115 + $0 * 23 }] {
            let with = dies(talks)
            XCTAssertEqual(Double(with.warnedAt ?? 0), 141, accuracy: 4, "\(talks)")
            XCTAssertEqual(Double(with.rangAt ?? 0), 220, accuracy: 4, "\(talks)")
        }
    }

    /// The sound drops out, or the phone moves from the home Wi-Fi to LiveKit, which
    /// starts its evidence afresh. It is back while somebody still talks.
    func testAShortDropoutDuringALongTalkIsNoLoss() {
        for (seconds, moves) in [(4, false), (8, false), (8, true)] {
            var ear = Ear()
            ear.hear(60, room)
            ear.hear(5, hiss, talk: .alive)
            if moves {
                ear.evidence.reset()
                ear.cover.look(.nobody, now: 65)
            }
            ear.hear(seconds, nil, talk: moves ? .nobody : .alive)
            ear.hear(50, hiss, talk: .alive)
            XCTAssertEqual(ear.isHeard, !moves, "\(seconds)")
            ear.hear(60, room)
            XCTAssertNil(ear.warnedAt, "\(seconds) \(moves)")
            XCTAssertTrue(ear.isHeard)
        }
    }

    func testAConnectionThatEndsDuringATalkIsToldAtOnceAsEver() {
        ear.hear(60, room)
        ear.hear(5, hiss, talk: .alive)
        ear.hear(40, nil, talk: .alive)
        XCTAssertEqual(Double(ear.warnedAt ?? 0), 65 + 34, accuracy: 2)
        ear.hear(20, hiss, talk: .alive)
        XCTAssertNil(ear.clearedAt)
        ear.hear(20, room)
        XCTAssertNotNil(ear.clearedAt)
    }

    /// Sound that comes and goes ends a warning only once it has stayed.
    func testATalkDoesNotVouchForARoomThatWasOnlyJustBack() {
        ear.hear(60, room)
        for _ in 0 ..< 12 where ear.warnedAt == nil {
            ear.hear(2, room)
            ear.hear(15, nil)
        }
        XCTAssertNotNil(ear.warnedAt)
        ear.hear(3, room)
        XCTAssertNil(ear.clearedAt)
        ear.hear(20, hiss, talk: .alive)
        XCTAssertFalse(ear.isHeard)
        XCTAssertNil(ear.clearedAt)
    }

    func testARoomOpenedDuringATalkIsNeitherHeardNorLost() {
        ear.drop.arm()
        ear.hear(50, hiss, talk: .alive)
        XCTAssertFalse(ear.isHeard)
        XCTAssertNil(ear.warnedAt)
        ear.hear(5, room)
        XCTAssertTrue(ear.isHeard)
    }

    /// Just connected, while the iPad needed a moment to hear its microphone.
    func testItsMicrophoneIsNotCalledDeadForThatMoment() {
        ear.hear(2, hiss, talk: .unknown)
        ear.hear(50, hiss, talk: .alive)
        XCTAssertFalse(ear.evidence.isMicrophoneSilent(now: 52))
        ear.hear(20, hiss, talk: .unknown)
        XCTAssertTrue(ear.evidence.isMicrophoneSilent(now: 72))
    }

    func testOnlyTheIPadsOwnWordCounts() {
        let says = { (text: String) in NurseryTalk(Data(text.utf8)) }
        XCTAssertEqual(says(#"{"type":"talk-ready","busy":true,"alive":true}"#), .alive)
        // One that doesn't say so counts as one whose microphone is dead.
        XCTAssertEqual(says(#"{"type":"talk-ready","busy":true}"#), .unknown)
        XCTAssertEqual(says(#"{"type":"talk-ready","busy":false,"pause":true}"#), NurseryTalk.nobody)
        XCTAssertEqual(says(#"{"type":"talk-off"}"#), NurseryTalk.nobody)
        XCTAssertNil(says(#"{"type":"talk-heard","id":"1","heard":true}"#))
        XCTAssertNil(says("nothing"))
        XCTAssertEqual(NurseryTalk(["talk": "busy-alive"]), .alive)
        XCTAssertEqual(NurseryTalk(["talk": "busy"]), .unknown)
        XCTAssertEqual(NurseryTalk(["talk": "pause"]), .nobody)
        XCTAssertEqual(NurseryTalk([:]), .nobody)
    }

    func testThroughLiveKitItsWordCountsOnlyWhileItIsRepeated() {
        var beat = TalkBeat()
        let says = { (now: TimeInterval, number: String) in beat.look(["talk": "busy-alive", "talkBeat": number], now: now) }
        XCTAssertEqual(says(0, "1"), .alive)
        XCTAssertEqual(says(14, "1"), .alive)
        XCTAssertEqual(says(14.5, "2"), .alive)
        XCTAssertEqual(says(29, "2"), .alive)
        XCTAssertEqual(says(30, "2"), .unknown)
        XCTAssertEqual(says(31, "3"), .alive)
        XCTAssertEqual(beat.look(["talk": "busy", "talkBeat": "3"], now: 32), .unknown)
        XCTAssertEqual(beat.look(["talk": "ready", "talkBeat": "3"], now: 90), .nobody)
        XCTAssertEqual(says(91, "3"), .alive)
        // One that never repeats it.
        XCTAssertEqual(beat.look(["talk": "busy-alive"], now: 100), .alive)
        XCTAssertEqual(beat.look(["talk": "busy-alive"], now: 115), .unknown)
    }

    func testAnIPadThatFallsSilentNoLongerVouchesForItsMicrophone() {
        XCTAssertEqual(NurseryTalk.alive.said(4), .alive)
        XCTAssertEqual(NurseryTalk.alive.said(5), .unknown)
        XCTAssertEqual(NurseryTalk.nobody.said(60), .nobody)
    }
}

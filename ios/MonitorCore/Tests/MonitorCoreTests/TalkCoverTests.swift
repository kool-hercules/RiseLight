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
    mutating func hear(_ seconds: Int, _ level: Double?, talk: Bool = false) {
        for _ in 0 ..< seconds {
            second += 1
            let now = TimeInterval(second)
            if level != nil { bytes += 1_000 }
            cover.look(isBusy: talk, now: now)
            if cover.isCovered {
                evidence.recordCovered(received: ["a": bytes], now: now)
            } else {
                evidence.record(received: ["a": bytes], level: level, now: now)
            }
            let snapshot = ListeningSnapshot(
                connected: true, microphonePublished: true, microphoneSubscribed: true, microphoneMuted: false,
                soundArriving: evidence.isArriving(now: now), microphoneAlive: evidence.isMicrophoneAlive(now: now),
                playoutRunning: true, interrupted: false
            )
            let finding = cover.judge(
                isHearing: snapshot.isHearingNursery,
                isArriving: evidence.isArriving(now: now) && !evidence.isMicrophoneSilent(now: now),
                isLost: drop.isAlerting
            )
            isHeard = finding != .lost && snapshot.isHearingNursery
            if finding == .held { loss.hold(now: now) } else { loss.look(sound: isHeard ? evidence.lastLiveSound : nil, now: now) }
            if snapshot.expectsSound { drop.arm() }
            if finding == .held {
                drop.hold(now: now)
            } else {
                switch drop.update(healthy: isHeard, now: now) {
                case .alarmStarted: warnedAt = second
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
        cover.look(isBusy: false, now: 1)
        XCTAssertFalse(cover.isCovered)
        cover.look(isBusy: true, now: 2)
        XCTAssertTrue(cover.isCovered && cover.isTalkedTo)
        cover.look(isBusy: false, now: 3)
        XCTAssertTrue(cover.isCovered)
        XCTAssertFalse(cover.isTalkedTo)
        cover.look(isBusy: false, now: 4.5)
        XCTAssertFalse(cover.isCovered)
    }

    func testAnIPadThatLostCountDoesNotHideItsRoom() {
        ear.hear(60, room)
        ear.hear(100, dead, talk: true)
        XCTAssertFalse(ear.cover.isCovered)
        ear.hear(60, dead, talk: true)
        XCTAssertNotNil(ear.warnedAt)
    }

    /// A dead microphone: the warning and the ring come when they would without the talk.
    func testATalkNeverTakesAWarningBackNorDelaysTheRing() {
        func lost(talk: Bool) -> Ear {
            var ear = Ear()
            ear.hear(60, room)
            ear.hear(50, dead)
            ear.hear(15, talk ? hiss : dead, talk: talk)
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
        ear.hear(60, hiss, talk: true)
        XCTAssertTrue(ear.isHeard)
        ear.hear(60, room)
        XCTAssertTrue(ear.isHeard)
        XCTAssertNil(ear.warnedAt)
    }

    func testSilenceInPlaceOfTheMicrophoneIsNoLossEither() {
        ear.hear(60, room)
        ear.hear(60, dead, talk: true)
        ear.hear(60, room)
        XCTAssertNil(ear.warnedAt)
    }

    /// The hiss must not make it pass for alive: only the talk itself doesn't count.
    func testAMicrophoneThatDiesDuringATalkIsToldAfterIt() {
        ear.hear(60, room)
        ear.hear(20, hiss, talk: true)
        ear.hear(200, dead)
        XCTAssertEqual(Double(ear.warnedAt ?? 0), 80 + 41, accuracy: 3)
        XCTAssertEqual(Double(ear.rangAt ?? 0), 80 + 120, accuracy: 3)
    }

    func testAConnectionThatEndsDuringATalkIsToldAtOnceAsEver() {
        ear.hear(60, room)
        ear.hear(5, hiss, talk: true)
        ear.hear(40, nil, talk: true)
        XCTAssertEqual(Double(ear.warnedAt ?? 0), 65 + 34, accuracy: 2)
        ear.hear(20, hiss, talk: true)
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
        ear.hear(20, hiss, talk: true)
        XCTAssertFalse(ear.isHeard)
        XCTAssertNil(ear.clearedAt)
    }

    func testARoomOpenedDuringATalkIsNeitherHeardNorLost() {
        ear.drop.arm()
        ear.hear(50, hiss, talk: true)
        XCTAssertFalse(ear.isHeard)
        XCTAssertNil(ear.warnedAt)
        ear.hear(5, room)
        XCTAssertTrue(ear.isHeard)
    }

    func testOnlyTheIPadsOwnWordCounts() {
        let says = { (text: String) in saysTalking(Data(text.utf8)) }
        XCTAssertEqual(says(#"{"type":"talk-ready","busy":true}"#), true)
        XCTAssertEqual(says(#"{"type":"talk-ready","busy":false,"pause":true}"#), false)
        XCTAssertNil(says(#"{"type":"talk-heard","id":"1","heard":true}"#))
        XCTAssertNil(says("nothing"))
        XCTAssertTrue(saysTalking(["talk": "busy"]))
        XCTAssertFalse(saysTalking(["talk": "pause"]))
        XCTAssertFalse(saysTalking([:]))
    }
}

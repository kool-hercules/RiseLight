import XCTest
@testable import MonitorCore

final class SoundLossTests: XCTestCase {
    /// The first second the ring is due, with sound in the seconds `heard` says.
    private func due(for seconds: Int = 1200, heard: (Int) -> Bool) -> Int? {
        var loss = SoundLoss()
        loss.begin(now: -1)
        var last: TimeInterval?
        return (0 ... seconds).first { second in
            if heard(second) { last = TimeInterval(second) }
            loss.look(sound: last, now: TimeInterval(second))
            return loss.isRingDue(now: TimeInterval(second))
        }
    }

    func testCountsFromTheLastRealSound() {
        XCTAssertEqual(due { $0 <= 300 }, 420)
    }

    func testNeverDueWhileSoundComes() {
        XCTAssertNil(due { _ in true })
        XCTAssertNil(due { $0 % 3 == 0 }, "a quiet room that sends less")
    }

    func testMomentsOfSoundDoNotStartTheCountAgain() {
        XCTAssertEqual(due { $0 <= 300 || $0 % 100 == 0 }, 420, "a second of it every 100")
        XCTAssertEqual(due { $0 <= 300 || (380 ... 388).contains($0) }, 420)
    }

    func testSteadySoundStartsItAgain() {
        XCTAssertEqual(due { $0 <= 300 || (380 ... 390).contains($0) }, 510)
    }

    /// Gaps the parent was never warned about don't make the ring come early.
    func testARoomHeardMostOfTheTimeIsNotLostYet() {
        let gaps: (Int) -> Bool = { $0 <= 600 && $0 % 17 >= 7 }
        XCTAssertNil(due(for: 600, heard: gaps))
        XCTAssertGreaterThan(due(heard: gaps) ?? 0, 630)
        XCTAssertLessThanOrEqual(due(for: 2000, heard: gaps) ?? .max, 1200)
    }

    func testALateFirstSoundEndsTheWaitForIt() {
        XCTAssertEqual(due { $0 == 100 }, 220)
    }

    func testARoomThatIsNotExpectedYetIsNoLoss() {
        var loss = SoundLoss()
        loss.look(sound: 0, now: 0)
        loss.begin(now: 500)
        for second in 501 ... 619 { loss.look(sound: 0, now: TimeInterval(second)) }
        XCTAssertFalse(loss.isRingDue(now: 619))
        loss.look(sound: 0, now: 620)
        XCTAssertTrue(loss.isRingDue(now: 620))
    }

    /// Sound until 20; the seconds the ring is due, with calls in between.
    private func dueSeconds(until end: Int, calls: (Int) -> Bool) -> [Int] {
        var loss = SoundLoss()
        loss.begin(now: -1)
        return (0 ... end).filter { second in
            let now = TimeInterval(second)
            if calls(second) {
                loss.hold(now: now)
                return false
            }
            loss.look(sound: TimeInterval(min(second, 20)), now: now)
            return loss.isRingDue(now: now)
        }
    }

    func testRingingGoesOnRightAfterAShortCall() {
        XCTAssertEqual(dueSeconds(until: 300) { (200 ..< 205).contains($0) }, Array(140 ..< 200) + Array(205 ... 300))
    }

    func testACallBeforeTheRingOnlyAddsItsOwnLength() {
        XCTAssertEqual(dueSeconds(until: 300) { (135 ..< 140).contains($0) }.first, 145)
        XCTAssertEqual(dueSeconds(until: 900) { $0 >= 100 && $0 % 100 < 5 }.first, 145, "one every 100 seconds")
        XCTAssertEqual(dueSeconds(until: 900) { $0 >= 30 && $0 % 10 < 5 }.first, 255, "half of the time")
    }

    /// iOS may stop the app during a call: then there is one look, at its end.
    func testARoomThatWasFineBeforeALongCallGetsItsFullTime() {
        var loss = SoundLoss()
        loss.begin(now: 0)
        for second in 1 ... 60 { loss.look(sound: TimeInterval(second), now: TimeInterval(second)) }
        loss.hold(now: 1000)
        for second in 1001 ... 1119 {
            loss.look(sound: 60, now: TimeInterval(second))
            XCTAssertFalse(loss.isRingDue(now: TimeInterval(second)))
        }
        loss.look(sound: 60, now: 1120)
        XCTAssertTrue(loss.isRingDue(now: 1120))
    }

    func testSoundAfterACallStartsTheCountAgain() {
        var loss = SoundLoss()
        loss.begin(now: 0)
        loss.look(sound: 1, now: 1)
        loss.look(sound: 1, now: 100)
        loss.hold(now: 200)
        for second in 201 ... 211 { loss.look(sound: TimeInterval(second), now: TimeInterval(second)) }
        loss.look(sound: 211, now: 330)
        XCTAssertFalse(loss.isRingDue(now: 330))
        loss.look(sound: 211, now: 331)
        XCTAssertTrue(loss.isRingDue(now: 331))
    }

    /// A dead microphone's encoded silence, also just after a new connection.
    func testEncodedSilenceIsNoSound() {
        var loss = SoundLoss()
        loss.begin(now: -1)
        var evidence = SoundEvidence()
        for second in 0 ... 200 {
            let now = TimeInterval(second)
            if second % 40 == 0 { evidence.reset() }
            evidence.record(received: ["a": UInt64(second + 1) * 100], level: second <= 20 ? 1e-3 : 2e-6, now: now)
            loss.look(sound: evidence.lastLiveSound, now: now)
            XCTAssertEqual(loss.isRingDue(now: now), second >= 140)
        }
    }
}

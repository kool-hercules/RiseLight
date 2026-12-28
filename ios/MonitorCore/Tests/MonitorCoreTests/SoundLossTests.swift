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

    func testACallOrARoomThatIsNotExpectedYetIsNoLoss() {
        var loss = SoundLoss()
        loss.look(sound: 0, now: 0)
        loss.begin(now: 500)
        for second in 501 ... 619 { loss.look(sound: 0, now: TimeInterval(second)) }
        XCTAssertFalse(loss.isRingDue(now: 619))
        loss.look(sound: 0, now: 620)
        XCTAssertTrue(loss.isRingDue(now: 620))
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

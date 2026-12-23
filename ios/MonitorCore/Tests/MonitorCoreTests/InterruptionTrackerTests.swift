import XCTest
@testable import MonitorCore

final class InterruptionTrackerTests: XCTestCase {
    func testTriesEveryFewSecondsWhenNobodyWillSayTheCallEnded() {
        var tracker = InterruptionTracker()
        XCTAssertFalse(tracker.shouldProbe(now: 0))
        XCTAssertTrue(tracker.foundHeld(now: 0))
        XCTAssertFalse(tracker.shouldProbe(now: 4))
        XCTAssertTrue(tracker.shouldProbe(now: 5))
        XCTAssertFalse(tracker.shouldProbe(now: 6))
        XCTAssertTrue(tracker.shouldProbe(now: 10))
        tracker.ended()
        XCTAssertFalse(tracker.isInterrupted)
        XCTAssertFalse(tracker.shouldProbe(now: 100))
    }

    func testLeavesAnAnnouncedCallAloneForFiveMinutes() {
        var tracker = InterruptionTracker()
        XCTAssertTrue(tracker.announced(now: 0))
        XCTAssertFalse(tracker.shouldProbe(now: 300))
        XCTAssertTrue(tracker.shouldProbe(now: 301))
        XCTAssertFalse(tracker.shouldProbe(now: 360))
        XCTAssertTrue(tracker.shouldProbe(now: 362))
    }

    /// Opening the app mid-call tries at once, fails, and must not count as over.
    func testStaysInterruptedWhenTakingTheSessionBackFails() {
        var tracker = InterruptionTracker()
        tracker.announced(now: 0)
        XCTAssertFalse(tracker.foundHeld(now: 20), "the parent was already told")
        XCTAssertTrue(tracker.isInterrupted)
        XCTAssertTrue(tracker.shouldProbe(now: 25))
    }
}

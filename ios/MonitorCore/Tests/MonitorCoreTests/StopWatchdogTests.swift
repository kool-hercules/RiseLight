import XCTest
@testable import MonitorCore

final class StopWatchdogTests: XCTestCase {
    func testArmsOnTheFirstTick() {
        var watchdog = StopWatchdog(fireAfter: 90, rearmEvery: 20)
        XCTAssertFalse(watchdog.isArmed)
        XCTAssertTrue(watchdog.shouldRearm(now: 1000))
        XCTAssertTrue(watchdog.isArmed)
    }

    func testPushesBackOnlyEveryRearmInterval() {
        var watchdog = StopWatchdog(fireAfter: 90, rearmEvery: 20)
        let rearms = (0 ... 100).filter { watchdog.shouldRearm(now: TimeInterval($0)) }
        XCTAssertEqual(rearms, [0, 20, 40, 60, 80, 100])
    }

    /// While ticks keep coming the notification is always at least
    /// fireAfter - rearmEvery seconds away, so it never fires during healthy
    /// monitoring.
    func testNeverLetsTheNotificationComeDueWhileTicking() {
        var watchdog = StopWatchdog(fireAfter: 90, rearmEvery: 20)
        var dueAt = -1.0
        for second in 0 ... 3600 {
            let now = TimeInterval(second)
            if watchdog.shouldRearm(now: now) { dueAt = now + watchdog.fireAfter }
            XCTAssertGreaterThan(dueAt - now, watchdog.fireAfter - watchdog.rearmEvery - 1)
        }
    }

    func testDisarmMakesTheNextTickRearm() {
        var watchdog = StopWatchdog(fireAfter: 90, rearmEvery: 20)
        XCTAssertTrue(watchdog.shouldRearm(now: 0))
        watchdog.disarm()
        XCTAssertFalse(watchdog.isArmed)
        XCTAssertTrue(watchdog.shouldRearm(now: 1))
    }

    func testAClockThatGoesBackwardsRearms() {
        var watchdog = StopWatchdog(fireAfter: 90, rearmEvery: 20)
        XCTAssertTrue(watchdog.shouldRearm(now: 500))
        XCTAssertTrue(watchdog.shouldRearm(now: 10))
    }
}

import XCTest
@testable import MonitorCore

final class PlayoutRestartPolicyTests: XCTestCase {
    /// Feeds one tick a second from `from` through `to` and returns the
    /// seconds at which a restart was requested.
    private func restarts(_ policy: inout PlayoutRestartPolicy, running: Bool, from: Int, to: Int, expected: Bool = true) -> [Int] {
        (from ... to).filter { policy.update(expected: expected, running: running, now: TimeInterval($0)) }
    }

    func testNeverRestartsARunningEngine() {
        var policy = PlayoutRestartPolicy()
        XCTAssertEqual(restarts(&policy, running: true, from: 0, to: 600), [])
    }

    func testNeverRestartsWhenTheEngineIsNotExpectedToRun() {
        var policy = PlayoutRestartPolicy()
        XCTAssertEqual(restarts(&policy, running: false, from: 0, to: 600, expected: false), [])
    }

    func testWaitsOutTheGraceBeforeTheFirstRestart() {
        var policy = PlayoutRestartPolicy(grace: 5)
        XCTAssertEqual(restarts(&policy, running: false, from: 100, to: 104), [])
        XCTAssertTrue(policy.update(expected: true, running: false, now: 105))
        XCTAssertEqual(policy.restarts, 1)
    }

    func testABriefStopDoesNotRestart() {
        var policy = PlayoutRestartPolicy(grace: 5)
        XCTAssertEqual(restarts(&policy, running: false, from: 0, to: 3), [])
        XCTAssertEqual(restarts(&policy, running: true, from: 4, to: 4), [])
        XCTAssertEqual(restarts(&policy, running: false, from: 5, to: 8), [])
    }

    /// The loop from the audit: an engine that never runs used to be rejoined
    /// every ~10s all night. Now the gaps double up to the cap.
    func testAnEngineThatNeverRunsBacksOffToTheCap() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10, maximumInterval: 300)
        let times = restarts(&policy, running: false, from: 0, to: 3600)
        let gaps = zip(times.dropFirst(), times).map { $0 - $1 }
        XCTAssertEqual(times.first, 5)
        XCTAssertEqual(Array(gaps.prefix(6)), [10, 20, 40, 80, 160, 300])
        XCTAssertTrue(gaps.allSatisfy { $0 <= 300 }, "never gives up for longer than the cap")
        XCTAssertLessThanOrEqual(times.count, 18, "an hour of a dead engine costs at most ~18 rejoins, not ~360")
    }

    /// Each rejoin drops the engine out of "expected" while it reconnects.
    /// That must not reset the backoff.
    func testReconnectingBetweenRestartsKeepsBackingOff() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10)
        var times: [Int] = []
        var second = 0
        while second < 400 {
            if policy.update(expected: true, running: false, now: TimeInterval(second)) {
                times.append(second)
                // Rejoining takes three seconds.
                for offset in 1 ... 3 { _ = policy.update(expected: false, running: false, now: TimeInterval(second + offset)) }
                second += 4
            } else {
                second += 1
            }
        }
        let gaps = zip(times.dropFirst(), times).map { $0 - $1 }
        XCTAssertEqual(Array(gaps.prefix(4)), [10, 20, 40, 80])
    }

    func testAnEngineThatRunsOnlyBrieflyKeepsBackingOff() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10, stableAfter: 60)
        XCTAssertEqual(restarts(&policy, running: false, from: 0, to: 5), [5])
        // Runs for 10s after the rejoin, then dies again.
        XCTAssertEqual(restarts(&policy, running: true, from: 6, to: 15), [])
        XCTAssertEqual(restarts(&policy, running: false, from: 16, to: 40), [21])
        XCTAssertEqual(policy.restarts, 2)
    }

    func testRunningSteadilyResetsTheBackoff() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10, stableAfter: 60)
        _ = restarts(&policy, running: false, from: 0, to: 200)
        XCTAssertGreaterThan(policy.restarts, 2)
        XCTAssertEqual(restarts(&policy, running: true, from: 201, to: 261), [])
        XCTAssertEqual(policy.restarts, 0)
        XCTAssertEqual(restarts(&policy, running: false, from: 262, to: 267), [267])
    }

    func testAllowRestartNowSkipsTheWaitButKeepsTheCount() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10)
        XCTAssertEqual(restarts(&policy, running: false, from: 0, to: 40), [5, 15, 35])
        policy.allowRestartNow()
        XCTAssertEqual(restarts(&policy, running: false, from: 41, to: 46), [41])
        XCTAssertEqual(policy.restarts, 4)
        // The next gap is the fourth step (80s), not back to 10s.
        XCTAssertEqual(restarts(&policy, running: false, from: 42, to: 120), [])
        XCTAssertTrue(policy.update(expected: true, running: false, now: 121))
    }

    func testOnlyOneRouteChangePerSteadyRunSkipsTheBackoff() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10)
        XCTAssertEqual(restarts(&policy, running: false, from: 0, to: 40), [5, 15, 35])
        // Headphones flapping every few seconds: the first change skips the
        // wait, later ones do not, so the engine is not rejoined every 5s.
        var requested: [Int] = []
        for second in 41 ... 120 {
            if second % 3 == 0 { policy.allowRestartAfterRouteChange() }
            if policy.update(expected: true, running: false, now: TimeInterval(second)) { requested.append(second) }
        }
        XCTAssertEqual(requested, [42])
        // After running steadily, the next change may skip the wait again.
        _ = restarts(&policy, running: true, from: 121, to: 181)
        XCTAssertEqual(policy.restarts, 0)
        _ = restarts(&policy, running: false, from: 182, to: 200)
        policy.allowRestartAfterRouteChange()
        XCTAssertTrue(policy.update(expected: true, running: false, now: 205))
    }

    func testTheEndOfAnInterruptionAlwaysSkipsTheBackoff() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10)
        XCTAssertEqual(restarts(&policy, running: false, from: 0, to: 40), [5, 15, 35])
        policy.allowRestartAfterRouteChange()
        XCTAssertEqual(restarts(&policy, running: false, from: 41, to: 50), [41])
        // The route skip is spent (the next step is at 121), but a call
        // ending still restarts right away.
        policy.allowRestartNow()
        XCTAssertEqual(restarts(&policy, running: false, from: 51, to: 60), [51])
    }

    func testASkipOnlyCoversAStopThatFollowsIt() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10)
        XCTAssertEqual(restarts(&policy, running: false, from: 0, to: 40), [5, 15, 35])
        // Headphones change while the engine runs, and it keeps running.
        policy.allowRestartAfterRouteChange()
        XCTAssertEqual(restarts(&policy, running: true, from: 41, to: 60), [])
        // A later, unrelated stop waits out the backoff (next step at 75),
        // not just the grace (66).
        XCTAssertEqual(restarts(&policy, running: false, from: 61, to: 74), [])
        XCTAssertTrue(policy.update(expected: true, running: false, now: 75))
    }

    func testASkippedWaitStillWaitsOutTheGrace() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10)
        XCTAssertEqual(restarts(&policy, running: false, from: 0, to: 35), [5, 15, 35])
        policy.allowRestartNow()
        XCTAssertEqual(restarts(&policy, running: false, from: 36, to: 45), [41])
    }

    func testResetForgetsEverything() {
        var policy = PlayoutRestartPolicy(grace: 5, interval: 10)
        _ = restarts(&policy, running: false, from: 0, to: 100)
        policy.reset()
        XCTAssertEqual(policy.restarts, 0)
        XCTAssertEqual(restarts(&policy, running: false, from: 101, to: 106), [106])
    }

    /// As the app uses it for a stream that never starts again after an outage:
    /// each rejoin takes a few seconds, during which nothing is expected.
    func testRejoinsForMissingAudioBackOffAndStopWhenItArrives() {
        var policy = PlayoutRestartPolicy(grace: 7, interval: 20, maximumInterval: 120)
        var rejoins: [Int] = []
        for second in 0 ... 600 {
            let connecting = rejoins.last.map { second - $0 <= 2 } ?? false
            if policy.update(expected: !connecting, running: false, now: TimeInterval(second)) { rejoins.append(second) }
        }
        XCTAssertEqual(rejoins, [7, 27, 67, 147, 267, 387, 507])
        for second in 601 ... 900 {
            XCTAssertFalse(policy.update(expected: true, running: true, now: TimeInterval(second)))
        }
    }
}

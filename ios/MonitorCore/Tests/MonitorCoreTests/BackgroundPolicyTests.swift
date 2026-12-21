import XCTest
@testable import MonitorCore

final class BackgroundPolicyTests: XCTestCase {
    private func running(backgroundSound: Bool = true) -> BackgroundPolicy {
        var policy = BackgroundPolicy()
        _ = policy.setBackgroundSound(backgroundSound)
        XCTAssertNil(policy.started(inBackground: false))
        return policy
    }

    func testDefaultsToBackgroundSoundOn() {
        XCTAssertTrue(BackgroundPolicy().backgroundSound)
    }

    func testNeverSuspendsWhileBackgroundSoundIsOn() {
        var policy = running(backgroundSound: true)
        XCTAssertNil(policy.didEnterBackground())
        XCTAssertFalse(policy.isSuspended)
        XCTAssertNil(policy.didReturnToForeground())
    }

    func testSuspendsOnBackgroundWhenOffAndRunning() {
        var policy = running(backgroundSound: false)
        XCTAssertEqual(policy.didEnterBackground(), .suspend)
        XCTAssertTrue(policy.isSuspended)
    }

    func testSuspendsOnlyOnce() {
        var policy = running(backgroundSound: false)
        XCTAssertEqual(policy.didEnterBackground(), .suspend)
        XCTAssertNil(policy.didEnterBackground())
    }

    func testNeverSuspendsWhenNotRunning() {
        var policy = BackgroundPolicy()
        _ = policy.setBackgroundSound(false)
        XCTAssertNil(policy.didEnterBackground())
        XCTAssertFalse(policy.isSuspended)
    }

    func testResumesOnForegroundWhenSuspended() {
        var policy = running(backgroundSound: false)
        _ = policy.didEnterBackground()
        XCTAssertEqual(policy.didReturnToForeground(), .resume)
        XCTAssertFalse(policy.isSuspended)
        // willEnterForeground then didBecomeActive: only the first resumes.
        XCTAssertNil(policy.didReturnToForeground())
    }

    func testForegroundWithoutSuspensionDoesNothing() {
        var policy = running(backgroundSound: false)
        XCTAssertNil(policy.didReturnToForeground())
    }

    func testStopWhileSuspendedIsNeverUndoneByResume() {
        var policy = running(backgroundSound: false)
        _ = policy.didEnterBackground()
        policy.stopped()
        XCTAssertNil(policy.didReturnToForeground())
        XCTAssertFalse(policy.isRunning)
        XCTAssertFalse(policy.isSuspended)
    }

    func testRevocationAfterResumeStaysStopped() {
        var policy = running(backgroundSound: false)
        _ = policy.didEnterBackground()
        _ = policy.didReturnToForeground()
        policy.stopped()
        XCTAssertNil(policy.didEnterBackground())
        XCTAssertNil(policy.didReturnToForeground())
    }

    func testTurningOnWhileSuspendedWaitsForForeground() {
        var policy = running(backgroundSound: false)
        _ = policy.didEnterBackground()
        XCTAssertNil(policy.setBackgroundSound(true))
        XCTAssertTrue(policy.isSuspended)
        XCTAssertEqual(policy.didReturnToForeground(), .resume)
    }

    func testTurningOffInTheForegroundDoesNotSuspendUntilBackground() {
        var policy = running(backgroundSound: true)
        XCTAssertNil(policy.setBackgroundSound(false))
        XCTAssertEqual(policy.didEnterBackground(), .suspend)
    }

    func testTurningOffWhileAlreadyInTheBackgroundSuspends() {
        var policy = running(backgroundSound: true)
        _ = policy.didEnterBackground()
        XCTAssertEqual(policy.setBackgroundSound(false), .suspend)
    }

    func testStartingInTheBackgroundWithItOffSuspendsRightAway() {
        var policy = BackgroundPolicy()
        _ = policy.setBackgroundSound(false)
        XCTAssertEqual(policy.started(inBackground: true), .suspend)
        XCTAssertTrue(policy.isSuspended)
        XCTAssertTrue(policy.isRunning)
        XCTAssertNil(policy.didEnterBackground())
        XCTAssertEqual(policy.didReturnToForeground(), .resume)
    }

    func testStartingInTheBackgroundWithItOnKeepsPlaying() {
        var policy = BackgroundPolicy()
        XCTAssertNil(policy.started(inBackground: true))
        XCTAssertFalse(policy.isSuspended)
    }

    func testRestartClearsSuspension() {
        var policy = running(backgroundSound: false)
        _ = policy.didEnterBackground()
        XCTAssertNil(policy.started(inBackground: false))
        XCTAssertFalse(policy.isSuspended)
        XCTAssertNil(policy.didReturnToForeground())
    }

    func testSettingSurvivesStop() {
        var policy = running(backgroundSound: false)
        policy.stopped()
        XCTAssertFalse(policy.backgroundSound)
    }
}

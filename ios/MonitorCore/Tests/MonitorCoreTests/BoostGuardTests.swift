import XCTest
@testable import MonitorCore

final class BoostGuardTests: XCTestCase {
    func testQuietRoomGetsTheFullBoost() {
        var guardrail = BoostGuard()
        // -49 dBFS peaks (the loudest measured from a quiet nursery).
        let gain = guardrail.gain(boost: 10, bufferPeak: 0.0035, elapsed: 0.01)
        XCTAssertEqual(gain, 10, accuracy: 0.0001)
    }

    func testLoudSoundIsHeldUnderTheCeiling() {
        var guardrail = BoostGuard(ceiling: 0.9)
        _ = guardrail.gain(boost: 10, bufferPeak: 0.003, elapsed: 0.01)
        let gain = guardrail.gain(boost: 10, bufferPeak: 0.5, elapsed: 0.01)
        XCTAssertEqual(gain, 1.8, accuracy: 0.0001)
        XCTAssertLessThanOrEqual(gain * 0.5, 0.9 + 1e-9)
    }

    func testNeverQuieterThanSent() {
        var guardrail = BoostGuard(ceiling: 0.9)
        XCTAssertEqual(guardrail.gain(boost: 10, bufferPeak: 1, elapsed: 0.01), 1)
        XCTAssertEqual(guardrail.gain(boost: 0.2, bufferPeak: 0, elapsed: 0.01), 1)
    }

    func testRecoversGraduallyAfterTheLoudSoundEnds() {
        var guardrail = BoostGuard(ceiling: 0.9, release: 2)
        _ = guardrail.gain(boost: 10, bufferPeak: 0.45, elapsed: 0.01)
        var last = guardrail.gain(boost: 10, bufferPeak: 0.001, elapsed: 0.01)
        XCTAssertLessThan(last, 2.1)
        var gains: [Double] = []
        for _ in 0 ..< 600 { // 6 seconds of quiet, 10 ms buffers
            let next = guardrail.gain(boost: 10, bufferPeak: 0.001, elapsed: 0.01)
            XCTAssertGreaterThanOrEqual(next, last - 1e-9)
            gains.append(next)
            last = next
        }
        // Not straight back to full boost (no pumping)...
        XCTAssertLessThan(gains[49], 3)
        // ...but there within a few seconds.
        XCTAssertEqual(gains.last!, 10, accuracy: 0.0001)
    }

    func testBoostChangeUsesTheHeldPeak() {
        var guardrail = BoostGuard(ceiling: 0.9)
        _ = guardrail.gain(boost: 1, bufferPeak: 0.3, elapsed: 0.01)
        XCTAssertEqual(guardrail.gain(boost: 10), 3, accuracy: 0.0001)
        XCTAssertEqual(guardrail.gain(boost: 2), 2, accuracy: 0.0001)
        guardrail.reset()
        XCTAssertEqual(guardrail.gain(boost: 10), 10, accuracy: 0.0001)
    }

    func testIgnoresBadInput() {
        var guardrail = BoostGuard()
        XCTAssertEqual(guardrail.gain(boost: 4, bufferPeak: .nan, elapsed: 0.01), 4)
        XCTAssertEqual(guardrail.gain(boost: .infinity, bufferPeak: 0, elapsed: 0.01), 1)
        XCTAssertEqual(guardrail.gain(boost: 4, bufferPeak: -0.45, elapsed: 0.01), 2, accuracy: 0.0001)
    }

    func testShouldApply() {
        XCTAssertTrue(BoostGuard.shouldApply(current: 10, next: 9.99))
        XCTAssertFalse(BoostGuard.shouldApply(current: 5, next: 5.1))
        XCTAssertTrue(BoostGuard.shouldApply(current: 5, next: 5.4))
        XCTAssertFalse(BoostGuard.shouldApply(current: 5, next: 5))
        XCTAssertTrue(BoostGuard.shouldApply(current: 0, next: 1))
    }

    func testTheLastSmallStepBackToTheChosenBoostIsApplied() {
        // 9.5 -> 10 is 0.45 dB: too small on its own, but it is the target.
        XCTAssertTrue(BoostGuard.shouldApply(current: 9.5, next: 10, boost: 10))
        XCTAssertFalse(BoostGuard.shouldApply(current: 9.0, next: 9.4, boost: 10))
        XCTAssertFalse(BoostGuard.shouldApply(current: 10, next: 10, boost: 10))
    }
}

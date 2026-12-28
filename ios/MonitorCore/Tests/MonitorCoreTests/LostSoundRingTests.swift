import XCTest
@testable import MonitorCore

final class LostSoundRingTests: XCTestCase {
    func testIsOffUntilTheParentTurnsItOn() {
        XCTAssertFalse(LostSoundRing().rings(isCapturing: false))
        XCTAssertFalse(LostSoundRing(stored: nil).rings(isCapturing: false))
        XCTAssertFalse(LostSoundRing(stored: Data("nonsense".utf8)).rings(isCapturing: false))
    }

    func testIsKeptAcrossLaunches() {
        var ring = LostSoundRing()
        ring.isEnabled = true
        XCTAssertTrue(LostSoundRing(stored: ring.data).rings(isCapturing: false))
    }

    func testOneUnreadableValueDoesNotTurnTheRingOff() {
        XCTAssertTrue(LostSoundRing(stored: Data(#"{"isEnabled":true}"#.utf8)).isEnabled)
        XCTAssertTrue(LostSoundRing(stored: Data(#"{"isEnabled":true,"isNursery":"?"}"#.utf8)).isEnabled)
    }

    func testANurseryMakesNoSoundWhateverTheSettingSays() {
        var ring = LostSoundRing()
        ring.isEnabled = true
        XCTAssertFalse(ring.rings(isCapturing: true))
        XCTAssertFalse(ring.notificationsSound(isPad: false, isCapturing: true))
        ring.isNursery = true
        XCTAssertFalse(ring.rings(isCapturing: false))
        XCTAssertFalse(ring.notificationsSound(isPad: false, isCapturing: false))
    }

    func testNotificationsSoundOnAPhoneOnly() {
        XCTAssertTrue(LostSoundRing().notificationsSound(isPad: false, isCapturing: false))
        XCTAssertFalse(LostSoundRing().notificationsSound(isPad: true, isCapturing: false))
    }
}

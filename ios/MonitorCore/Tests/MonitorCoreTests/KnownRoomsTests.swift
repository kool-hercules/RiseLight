import XCTest
@testable import MonitorCore

final class KnownRoomsTests: XCTestCase {
    func testRemembersRoomsAcrossALaunch() {
        var known = KnownRooms(deviceId: "phone")
        XCTAssertFalse(known.contains("leo"))
        XCTAssertTrue(known.insert("LEO"))
        XCTAssertFalse(known.insert("leo"))
        let relaunched = KnownRooms(stored: known.data, deviceId: "phone")
        XCTAssertTrue(relaunched.contains("leo"))
        XCTAssertFalse(relaunched.contains("maya"))
        XCTAssertFalse(relaunched.contains(nil))
    }

    func testRemembersTheOnlyNurseryOfAFamilyThatNamesNone() {
        var known = KnownRooms(deviceId: "phone")
        known.insert(nil)
        XCTAssertTrue(KnownRooms(stored: known.data, deviceId: "phone").contains(nil))
    }

    func testForgetsARemovedRoomAndKeepsTheRest() {
        var known = KnownRooms(deviceId: "phone")
        known.insert("leo")
        known.insert("maya")
        known.insert(nil)
        known.remove("LEO")
        let relaunched = KnownRooms(stored: known.data, deviceId: "phone")
        XCTAssertFalse(relaunched.contains("leo"))
        XCTAssertTrue(relaunched.contains("maya"))
        XCTAssertTrue(relaunched.contains(nil))
    }

    /// As NurseryAudioController.start does it, with the alarm timer.
    private func alarmsAfter30s(opening nurseryId: String?, known: inout KnownRooms) -> Bool {
        let drop = DropAlertTimer(threshold: 30)
        if known.armsFromStart(nurseryId) { drop.arm() }
        drop.update(healthy: false, now: 0)
        return drop.update(healthy: false, now: 30) == .alarmStarted
    }

    func testARoomPickedAfterARemovalAlarmsThoughNeverHeard() {
        var known = KnownRooms(deviceId: "phone")
        known.insert("leo")
        known.remove("leo")
        XCTAssertTrue(alarmsAfter30s(opening: "guest", known: &known))
        // Closed before anything was heard, and opened again.
        var relaunched = KnownRooms(stored: known.data, deviceId: "phone")
        XCTAssertTrue(alarmsAfter30s(opening: "guest", known: &relaunched))
    }

    func testAHomeNurseryNobodyChoseOrHeardWaitsQuietly() {
        var known = KnownRooms(deviceId: "phone")
        XCTAssertFalse(alarmsAfter30s(opening: nil, known: &known))
        known.insert(nil)
        XCTAssertTrue(alarmsAfter30s(opening: nil, known: &known))
    }

    func testStartsFromNothingForAnotherDeviceOrUnreadableData() {
        var known = KnownRooms(deviceId: "phone")
        known.insert("leo")
        XCTAssertFalse(KnownRooms(stored: known.data, deviceId: "paired-again").contains("leo"))
        XCTAssertFalse(KnownRooms(stored: Data("nonsense".utf8), deviceId: "phone").contains("leo"))
        XCTAssertFalse(KnownRooms(stored: nil, deviceId: "phone").contains("leo"))
    }
}

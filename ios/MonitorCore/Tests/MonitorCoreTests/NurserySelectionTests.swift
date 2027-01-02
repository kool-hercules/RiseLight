import XCTest
@testable import MonitorCore

final class NurserySelectionTests: XCTestCase {
    private func result(_ json: String, status: Int = 200, expecting: String? = nil) -> MediaTokenResult {
        MediaTokenResult(status: status, body: Data(json.utf8), expecting: expecting)
    }

    func testRequestNamesTheNurseryOnlyWhenOneWasChosen() {
        XCTAssertEqual(String(decoding: mediaTokenRequestBody(nurseryId: nil), as: UTF8.self), #"{"purpose":"audio"}"#)
        XCTAssertEqual(String(decoding: mediaTokenRequestBody(nurseryId: "leo"), as: UTF8.self), #"{"nurseryId":"leo","purpose":"audio"}"#)
        XCTAssertEqual(String(decoding: mediaTokenRequestBody(nurseryId: "leo", wasHomeOnly: true), as: UTF8.self), #"{"nurseryId":"leo","purpose":"audio","wasHomeOnly":true}"#)
    }

    func testReadsWhichRoomTheTokenOpens() {
        let json = #"{"token":"t","wsUrl":"wss://x","nursery":{"id":"leo","displayName":"Leo"},"nurseryCount":2}"#
        XCTAssertEqual(result(json, expecting: "leo"), .token(token: "t", wsUrl: "wss://x", nursery: TokenNursery(id: "leo", name: "Leo", isOnlyOne: false)))
    }

    func testNeverAcceptsAnotherRoomThanTheOneChosen() {
        XCTAssertEqual(result(#"{"token":"t","wsUrl":"wss://x","nursery":{"id":"maya","displayName":"Maya"}}"#, expecting: "leo"), .retry)
        // A server from before nurseries ignores the choice.
        XCTAssertEqual(result(#"{"token":"t","wsUrl":"wss://x"}"#, expecting: "leo"), .retry)
        XCTAssertEqual(result(#"{"token":"t","wsUrl":"wss://x"}"#), .token(token: "t", wsUrl: "wss://x", nursery: nil))
    }

    func testARefusedRoomKeepsTryingButARefusedDeviceStops() {
        XCTAssertEqual(result(#"{"error":"That nursery is not available to this device"}"#, status: 404, expecting: "leo"), .retry)
        XCTAssertEqual(result("{}", status: 401), .accessRemoved)
        XCTAssertEqual(result("{}", status: 403), .accessRemoved)
    }

    func testARemovedRoomStopsWithoutBeingTakenForARemovedDeviceOrAFailure() {
        let json = #"{"reason":"nursery_removed","nurseryName":"Leo","error":"This nursery was removed"}"#
        XCTAssertEqual(result(json, status: 410, expecting: "leo"), .nurseryRemoved(name: "Leo"))
        XCTAssertEqual(result(#"{"reason":"nursery_removed"}"#, status: 410), .nurseryRemoved(name: nil))
        // Only the server's own word: anything else may be a passing fault.
        XCTAssertEqual(result("Gone", status: 410, expecting: "leo"), .retry)
        XCTAssertEqual(result(#"{"error":"Gone"}"#, status: 410, expecting: "leo"), .retry)
        XCTAssertEqual(result(json, status: 503, expecting: "leo"), .retry)
    }

    func testARemovedRoomIsNamedInItsNotification() {
        XCTAssertEqual(MonitorAlertText.nurseryRemoved(room: "Leo").title, "Leo was removed")
        XCTAssertTrue(MonitorAlertText.nurseryRemoved(room: "Leo").body.contains("not listening"))
        XCTAssertEqual(MonitorAlertText.nurseryRemoved(room: nil).title, "Nursery removed")
        XCTAssertEqual(
            MonitorAlertText.nurseryRemoved(room: "Leo", stillListening: "Maya").body,
            "Your family removed Leo from RiseLight. This phone is still listening to Maya."
        )
    }

    func testAWarningAboutSeveralRoomsNamesThemAll() {
        XCTAssertNil(MonitorAlertText.names([]))
        XCTAssertNil(MonitorAlertText.names([nil]))
        XCTAssertEqual(MonitorAlertText.names(["Maya"]), "Maya")
        XCTAssertEqual(MonitorAlertText.names(["Maya", "Leo"]), "Maya and Leo")
        XCTAssertEqual(MonitorAlertText.stopped(room: MonitorAlertText.names(["Maya", "Leo"])).title, "Maya and Leo: monitor stopped")
    }

    func testAsksOnceAboutARoomWithNoNurseryInIt() {
        var check = AbsentNurseryCheck(after: 10)
        XCTAssertFalse(check.update(connected: true, nurseryInRoom: false, now: 100))
        XCTAssertFalse(check.update(connected: true, nurseryInRoom: false, now: 109))
        XCTAssertTrue(check.update(connected: true, nurseryInRoom: false, now: 110))
        // Rejoining, and then still nobody there: not again.
        XCTAssertFalse(check.update(connected: false, nurseryInRoom: false, now: 111))
        XCTAssertFalse(check.update(connected: true, nurseryInRoom: false, now: 200))
        // It came back and went again: ask again.
        XCTAssertFalse(check.update(connected: true, nurseryInRoom: true, now: 201))
        XCTAssertFalse(check.update(connected: true, nurseryInRoom: false, now: 202))
        XCTAssertTrue(check.update(connected: true, nurseryInRoom: false, now: 212))
    }

    func testDoesNotCountTimeSpentReconnecting() {
        var check = AbsentNurseryCheck(after: 10)
        XCTAssertFalse(check.update(connected: true, nurseryInRoom: false, now: 100))
        XCTAssertFalse(check.update(connected: false, nurseryInRoom: false, now: 105))
        XCTAssertFalse(check.update(connected: true, nurseryInRoom: false, now: 112))
        XCTAssertTrue(check.update(connected: true, nurseryInRoom: false, now: 122))
    }

    func testAnArmedTimerAlarmsForARoomThatNeverSendsSound() {
        let timer = DropAlertTimer(threshold: 30)
        timer.reset()
        timer.arm()
        XCTAssertNil(timer.update(healthy: false, now: 100))
        XCTAssertNil(timer.update(healthy: false, now: 129))
        XCTAssertEqual(timer.update(healthy: false, now: 130), .alarmStarted)
        XCTAssertEqual(timer.update(healthy: true, now: 131), .alarmCleared)
    }

    func testAlertsNameTheRoomWhenThereIsMoreThanOne() {
        for text in [
            MonitorAlertText.lost(room: "Leo", cause: .nursery), .lost(room: "Leo", cause: .phone), .lost(room: "Leo", cause: .unclear),
            .suspended(room: "Leo"), .stopped(room: "Leo"), .interrupted(room: "Leo")
        ] {
            XCTAssertTrue(text.title.hasPrefix("Leo: "), text.title)
        }
        XCTAssertEqual(MonitorAlertText.lost(room: "Leo", cause: .phone).body, "This phone lost its connection to Leo.")
        XCTAssertEqual(
            MonitorAlertText.lost(room: "Leo", cause: .unclear).body,
            "This phone gets no sound from Leo. Check the device in that room and this phone's connection."
        )
    }

    func testAlertsAreUnchangedForOneNursery() {
        XCTAssertEqual(MonitorAlertText.lost(room: nil, cause: .nursery).title, "Nursery monitor lost")
        XCTAssertEqual(MonitorAlertText.lost(room: nil, cause: .nursery).body, "The nursery stopped sending audio. Check the nursery device.")
        XCTAssertEqual(MonitorAlertText.lost(room: nil, cause: .phone).body, "This phone lost its connection to the nursery.")
        XCTAssertEqual(
            MonitorAlertText.lost(room: nil, cause: .unclear).body,
            "This phone gets no sound from the nursery. Check the device in the nursery and this phone's connection."
        )
        XCTAssertEqual(MonitorAlertText.suspended(room: nil).title, "Nursery monitor paused")
        XCTAssertEqual(MonitorAlertText.stopped(room: nil).title, "Nursery monitor stopped")
        XCTAssertEqual(
            MonitorAlertText.stopped(room: nil).body,
            "RiseLight is no longer running, so this phone is not listening to the nursery. Open RiseLight to resume."
        )
        XCTAssertEqual(MonitorAlertText.interrupted(room: nil).title, "Nursery audio paused")
    }
}

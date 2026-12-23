import XCTest
@testable import MonitorCore

final class NurserySelectionTests: XCTestCase {
    private func result(_ json: String, status: Int = 200, expecting: String? = nil) -> MediaTokenResult {
        MediaTokenResult(status: status, body: Data(json.utf8), expecting: expecting)
    }

    func testRequestNamesTheNurseryOnlyWhenOneWasChosen() {
        XCTAssertEqual(String(decoding: mediaTokenRequestBody(nurseryId: nil), as: UTF8.self), #"{"purpose":"audio"}"#)
        XCTAssertEqual(String(decoding: mediaTokenRequestBody(nurseryId: "leo"), as: UTF8.self), #"{"nurseryId":"leo","purpose":"audio"}"#)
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
            MonitorAlertText.lost(room: "Leo", connected: true), .lost(room: "Leo", connected: false),
            .suspended(room: "Leo"), .stopped(room: "Leo"), .interrupted(room: "Leo")
        ] {
            XCTAssertTrue(text.title.hasPrefix("Leo: "), text.title)
        }
        XCTAssertEqual(MonitorAlertText.lost(room: "Leo", connected: false).body, "This phone lost its connection to Leo.")
    }

    func testAlertsAreUnchangedForOneNursery() {
        XCTAssertEqual(MonitorAlertText.lost(room: nil, connected: true).title, "Nursery monitor lost")
        XCTAssertEqual(MonitorAlertText.lost(room: nil, connected: true).body, "The nursery stopped sending audio. Check the nursery device.")
        XCTAssertEqual(MonitorAlertText.lost(room: nil, connected: false).body, "This phone lost its connection to the nursery.")
        XCTAssertEqual(MonitorAlertText.suspended(room: nil).title, "Nursery monitor paused")
        XCTAssertEqual(MonitorAlertText.stopped(room: nil).title, "Nursery monitor stopped")
        XCTAssertEqual(
            MonitorAlertText.stopped(room: nil).body,
            "RiseLight is no longer running, so this phone is not listening to the nursery. Open RiseLight to resume."
        )
        XCTAssertEqual(MonitorAlertText.interrupted(room: nil).title, "Nursery audio paused")
    }
}

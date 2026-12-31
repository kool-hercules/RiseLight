import XCTest
@testable import MonitorCore

final class TalkTurnTests: XCTestCase {
    func testLastsUntilItIsEnded() {
        var turn = TalkTurn()
        XCTAssertNil(turn.nurseryId)
        XCTAssertFalse(turn.end())
        turn.begin("maya", now: 100)
        XCTAssertEqual(turn.nurseryId, "maya")
        XCTAssertFalse(turn.isOverdue(now: 160))
        XCTAssertTrue(turn.end())
        XCTAssertNil(turn.nurseryId)
        XCTAssertFalse(turn.isOverdue(now: 1_000))
    }

    func testNeverKeepsARoomSilentWhenThePageIsGone() {
        var turn = TalkTurn()
        turn.begin("maya", now: 100)
        XCTAssertTrue(turn.isOverdue(now: 166))
        turn.begin("maya", now: 200)
        XCTAssertFalse(turn.isOverdue(now: 230))
    }
}

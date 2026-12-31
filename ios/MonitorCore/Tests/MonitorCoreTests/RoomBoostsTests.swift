import XCTest
@testable import MonitorCore

final class RoomBoostsTests: XCTestCase {
    func testARoomWithoutItsOwnFollowsTheRest() {
        var boosts = RoomBoosts()
        XCTAssertEqual(boosts.gain(for: "maya"), 1)
        boosts.set(5.62, for: nil)
        XCTAssertEqual(boosts.gain(for: "maya"), 5.62)
        XCTAssertEqual(boosts.gain(for: nil), 5.62)
    }

    func testOneRoomNeverChangesAnother() {
        var boosts = RoomBoosts()
        boosts.set(5.62, for: nil)
        boosts.set(10, for: "maya")
        XCTAssertEqual(boosts.gain(for: "maya"), 10)
        XCTAssertEqual(boosts.gain(for: "leo"), 5.62)
        boosts.set(1, for: "leo")
        XCTAssertEqual(boosts.gain(for: "maya"), 10)
        // The page says the general one again whenever a room starts.
        boosts.set(3.16, for: nil)
        XCTAssertEqual(boosts.gain(for: "maya"), 10)
        XCTAssertEqual(boosts.gain(for: "leo"), 1)
    }

    func testAPageThatKnowsNoRoomsSetsThemAll() {
        var boosts = RoomBoosts()
        boosts.set(10, for: nil)
        XCTAssertEqual(["maya", "leo"].map { boosts.gain(for: $0) }, [10, 10])
        boosts.set(1, for: nil)
        XCTAssertEqual(["maya", "leo"].map { boosts.gain(for: $0) }, [1, 1])
    }

    /// Two loud rooms at Max, one from the home Wi-Fi and one through LiveKit.
    func testTwoEnginesTogetherStayUnderFullScale() {
        var rooms = [BoostGuard(), BoostGuard()]
        var sum = 0.0
        for at in rooms.indices {
            rooms[at].ceiling = RoomBoosts.ceiling(engines: 2)
            sum += 0.3 * rooms[at].gain(boost: 10, bufferPeak: 0.3, elapsed: 0.01)
        }
        XCTAssertLessThanOrEqual(sum, BoostGuard.fullCeiling + 1e-9)
        XCTAssertEqual(RoomBoosts.ceiling(engines: 1), BoostGuard().ceiling)
        XCTAssertEqual(RoomBoosts.ceiling(engines: 0), BoostGuard().ceiling)
        // A quiet room keeps all of its volume.
        XCTAssertEqual(rooms[0].gain(boost: 10, bufferPeak: 0.001, elapsed: 60), 10)
    }
}

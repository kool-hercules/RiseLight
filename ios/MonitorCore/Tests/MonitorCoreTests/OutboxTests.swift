import XCTest
@testable import MonitorCore

final class OutboxTests: XCTestCase {
    /// What a notification service holds: the warnings that are up.
    private final class Service: @unchecked Sendable {
        private let lock = NSLock()
        private var warnings: [String: Int] = [:]
        var up: [String: Int] { lock.withLock { warnings } }
        func post(_ id: String, _ version: Int) { lock.withLock { warnings[id] = version } }
        func clear(_ id: String) { lock.withLock { warnings[id] = nil } }
    }

    func testNobodyWaitsForAServiceThatDoesNotAnswer() async {
        let outbox = Outbox(label: "test")
        let service = Service()
        let answers = DispatchSemaphore(value: 0)
        let began = Date()
        outbox.send { answers.wait(); service.clear("drop") }
        outbox.send { service.post("drop", 1) }
        XCTAssertLessThan(Date().timeIntervalSince(began), 1)
        XCTAssertEqual(service.up, [:])
        answers.signal()
        await outbox.emptied()
        // The clear was asked for first, so it can't take the alarm down.
        XCTAssertEqual(service.up, ["drop": 1])
    }

    func testKeepsTheOrder() async {
        let outbox = Outbox(label: "test")
        let service = Service()
        for version in 0 ..< 500 {
            outbox.send { service.clear("drop") }
            outbox.send { service.post("drop", version) }
        }
        await outbox.emptied()
        XCTAssertEqual(service.up, ["drop": 499])
        outbox.send { service.clear("drop") }
        await outbox.emptied()
        XCTAssertEqual(service.up, [:])
    }
}

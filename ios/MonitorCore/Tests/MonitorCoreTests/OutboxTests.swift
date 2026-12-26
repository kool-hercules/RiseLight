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

    private func takeDown(_ id: String, in service: Service, _ outbox: Outbox) {
        outbox.takeDown([id], againAfter: 0.2) { service.clear(id) } later: { $0.forEach(service.clear) }
    }

    func testTakesDownAWarningThatOnlyShowsUpAfterwards() async {
        let outbox = Outbox(label: "test")
        let service = Service()
        outbox.post("drop") {}
        takeDown("drop", in: service, outbox)
        // The service was still putting it up.
        outbox.send { service.post("drop", 1) }
        await outbox.emptied()
        XCTAssertEqual(service.up, [:])
    }

    func testNeverTakesDownANewerWarning() async {
        let outbox = Outbox(label: "test")
        let service = Service()
        outbox.post("drop") { service.post("drop", 1) }
        outbox.post("removed") { service.post("removed", 1) }
        outbox.takeDown(["drop", "removed"], againAfter: 0.2) {} later: { $0.forEach(service.clear) }
        outbox.post("drop") { service.post("drop", 2) }
        await outbox.emptied()
        XCTAssertEqual(service.up, ["drop": 2])
    }

    func testWaitsForTheSecondTimeFromWhenTheFirstIsThrough() async {
        let outbox = Outbox(label: "test")
        let service = Service()
        outbox.takeDown(["drop"], againAfter: 0.2) { Thread.sleep(forTimeInterval: 0.5) } later: { $0.forEach(service.clear) }
        outbox.send { service.post("drop", 1) }
        outbox.send { XCTAssertEqual(service.up, ["drop": 1]) }
        await outbox.emptied()
        XCTAssertEqual(service.up, [:])
    }
}

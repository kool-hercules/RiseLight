import XCTest
@testable import MonitorCore

final class LossCauseTests: XCTestCase {
    private func cause(
        network: Bool = true, connectedFor: TimeInterval? = 60, inRoom: Bool = true, published: Bool = true,
        subscribed: Bool = true, muted: Bool = false, arriving: Bool = false, alive: Bool = true, playing: Bool = true
    ) -> LossCause {
        .of(networkAvailable: network, connectedFor: connectedFor, snapshot: inRoom ? ListeningSnapshot(
            connected: true, microphonePublished: published, microphoneSubscribed: subscribed, microphoneMuted: muted,
            soundArriving: arriving, microphoneAlive: alive, playoutRunning: playing, interrupted: false
        ) : nil)
    }

    func testNothingFromTheNurseryOnASteadyConnection() {
        XCTAssertEqual(cause(), .nursery)
        XCTAssertEqual(cause(inRoom: false), .nursery)
        XCTAssertEqual(cause(published: false), .nursery)
        XCTAssertEqual(cause(muted: true), .nursery)
        XCTAssertEqual(cause(arriving: true, alive: false), .nursery)
    }

    /// The iPad stops, and the phone moves from the home Wi-Fi to LiveKit just then.
    func testBlamesNobodyWhileMovingOrJustConnected() {
        XCTAssertEqual(cause(connectedFor: nil, inRoom: false), .unclear)
        XCTAssertEqual(cause(connectedFor: 0), .unclear)
        XCTAssertEqual(cause(connectedFor: 4.9, inRoom: false), .unclear)
        XCTAssertEqual(cause(connectedFor: 5), .nursery)
    }

    func testBlamesNobodyWhenThisPhoneMissesWhatIsSent() {
        XCTAssertEqual(cause(subscribed: false), .unclear)
        XCTAssertEqual(cause(arriving: true, playing: false), .unclear)
    }

    func testAPhoneWithoutNetworkIsThePhone() {
        XCTAssertEqual(cause(network: false, connectedFor: nil, inRoom: false), .phone)
        XCTAssertEqual(cause(network: false), .phone)
    }
}

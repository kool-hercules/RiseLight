import XCTest
@testable import MonitorCore
#if canImport(CryptoKit)
import CryptoKit
#endif

private let certificate = Array(repeating: "AB", count: 32).joined(separator: ":")
private func sessionDescription(_ lines: String...) -> String { (["v=0", "a=fingerprint:sha-256 \(certificate)"] + lines).joined(separator: "\r\n") + "\r\n" }

final class HomeAddressesTests: XCTestCase {
    func testKnowsHomeAddresses() {
        for home in ["10.0.0.4", "192.168.1.20", "172.16.0.1", "172.31.255.1", "169.254.3.4", "fd12:3456::1", "fe80::1", "0b0c-1d.local"] {
            XCTAssertTrue(HomeAddresses.isHome(home), home)
        }
        for other in ["8.8.8.8", "172.32.0.1", "100.64.0.1", "2600:1700::1", "192.168.1", "192.168.1.300", "evil.example.local.com", ".local", "a.b.local", ""] {
            XCTAssertFalse(HomeAddresses.isHome(other), other)
        }
    }

    func testLeavesOnlyHomeAddressesInADescription() {
        let sdp = HomeAddresses.only(in: sessionDescription(
            "c=IN IP4 8.8.8.8", "a=rtcp:9 IN IP4 8.8.8.8",
            "a=candidate:1 1 udp 2122 192.168.1.20 50000 typ host generation 0",
            "a=candidate:2 1 udp 2122 2600:1700::1 50001 typ host",
            "a=candidate:3 1 udp 1000 192.168.1.20 50002 typ srflx raddr 0.0.0.0 rport 0"
        ))
        XCTAssertFalse(sdp.contains("8.8.8.8"))
        XCTAssertEqual(sdp.components(separatedBy: "a=candidate:").count, 2)
        XCTAssertTrue(HomeAddresses.hasAny(in: sdp))
        let found = HomeAddresses.firstEndpoint(in: sdp)
        XCTAssertEqual(found?.host, "192.168.1.20")
        XCTAssertEqual(found?.port, 50000)
        XCTAssertNil(HomeAddresses.firstEndpoint(in: sessionDescription("a=candidate:1 1 udp 2122 abc.local 50000 typ host")))
        XCTAssertFalse(HomeAddresses.hasAny(in: sessionDescription()))
    }

    func testTellsWhetherARouteStaysHome() {
        XCTAssertTrue(HomeAddresses.staysHome(local: "192.168.1.2", remote: "192.168.1.3"))
        XCTAssertTrue(HomeAddresses.staysHome(local: nil, remote: nil))
        XCTAssertTrue(HomeAddresses.staysHome(local: "2600:1700:0:1::2", remote: "2600:1700:0:1:a:b:c:d"))
        XCTAssertFalse(HomeAddresses.staysHome(local: "2600:1700:0:2::2", remote: "2600:1700:0:1::3"))
        XCTAssertFalse(HomeAddresses.staysHome(local: "192.168.1.2", remote: "8.8.8.8"))
    }
}

final class DirectGrantTests: XCTestCase {
    private func encoded(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private func claims(_ changes: [String: Any] = [:]) -> String {
        let claims: [String: Any] = ["aud": "stream", "kind": "nursery", "nursery": "leo", "device": "ipad", "fingerprint": certificate, "at": 1000, "exp": 50000]
        return encoded(try! JSONSerialization.data(withJSONObject: claims.merging(changes) { $1 }, options: .sortedKeys))
    }

    private func holds(_ payload: String, nursery: String = "LEO", sdp: String = sessionDescription(), now: Double = 2000, signed: Bool = true) -> Bool {
        DirectGrant.vouches("\(payload).c2ln", forNursery: nursery, sdp: sdp, publicKey: "a2V5", now: now) { key, signature, content in
            signed && key == Data("key".utf8) && signature == Data("sig".utf8) && content == Data(payload.utf8)
        }
    }

    func testAcceptsOnlyTheRightNurserysWord() {
        XCTAssertTrue(holds(claims()))
        XCTAssertFalse(holds(claims(), signed: false))
        XCTAssertFalse(holds(claims(), nursery: "maya"))
        XCTAssertFalse(holds(claims(), now: 50000))
        XCTAssertFalse(holds(claims(["kind": "member"])))
        XCTAssertFalse(holds(claims(["aud": "device"])))
        XCTAssertFalse(holds(claims(["exp": 1000 + DirectGrant.longest + 1])))
        XCTAssertFalse(holds(claims(["fingerprint": "CD" + certificate.dropFirst(2)])))
        XCTAssertFalse(holds(claims(), sdp: sessionDescription("a=fingerprint:sha-256 CD\(certificate.dropFirst(2))")))
        XCTAssertFalse(holds("rubbish"))
    }

    #if canImport(CryptoKit)
    func testChecksTheSignatureItself() throws {
        let key = P256.Signing.PrivateKey()
        let content = Data(claims().utf8)
        let signature = try key.signature(for: content).rawRepresentation
        let text = "\(claims()).\(encoded(signature))"
        let vouches = { (text: String, key: P256.Signing.PrivateKey) in
            DirectGrant.vouches(text, forNursery: "leo", sdp: sessionDescription(), publicKey: self.encoded(key.publicKey.x963Representation), now: 2000, verify: DirectGrant.verifySignature)
        }
        XCTAssertTrue(vouches(text, key))
        XCTAssertFalse(vouches(text, P256.Signing.PrivateKey()))
    }
    #endif

    func testServerTimeCantBeSetBack() {
        let start = Date()
        let clock = ServerClock(at: 5000, wall: start, steady: 10)
        XCTAssertEqual(clock.now(wall: start.addingTimeInterval(-3600), steady: 12), 7000, accuracy: 1)
        XCTAssertEqual(clock.now(wall: start.addingTimeInterval(60), steady: 12), 65000, accuracy: 1)
    }
}

final class DirectMessagesTests: XCTestCase {
    func testReadsWhatTheServiceSays() {
        XCTAssertEqual(LineMessage(#"{"type":"welcome"}"#), .welcome)
        XCTAssertEqual(LineMessage(#"{"type":"presence","nursery":true,"direct":true}"#), .presence(nursery: true, direct: true))
        XCTAssertEqual(LineMessage(#"{"type":"answer","session":"s","sdp":"v=0","grant":"g"}"#), .answer(session: "s", sdp: "v=0", grant: "g"))
        XCTAssertEqual(LineMessage(#"{"type":"refused","session":"s","reason":"full"}"#), .refused(session: "s", reason: "full"))
        XCTAssertEqual(LineMessage(#"{"type":"bye","session":"s"}"#), .bye(session: "s"))
        for odd in ["", "pong", "[]", #"{"type":"nursery-awake"}"#, #"{"type":"answer","session":"s"}"#, #"{"type":"bye"}"#] { XCTAssertNil(LineMessage(odd), odd) }
        XCTAssertEqual(DirectMessage.needLiveKit, #"{"type":"need-livekit"}"#)
        XCTAssertEqual(DirectMessage.here, #"{"picture":false,"type":"here"}"#)
        XCTAssertTrue(isGoodbye(Data(DirectMessage.bye().utf8)))
        XCTAssertFalse(isGoodbye(Data(#"{"type":"microphone","level":0}"#.utf8)))
    }

    func testReadsWhatOurServerAnswers() {
        let read = { (status: Int, body: String) in DirectAnswer(status: status, body: Data(body.utf8)) }
        XCTAssertEqual(read(200, #"{"enabled":false}"#), .off)
        XCTAssertEqual(read(200, #"{"enabled":true,"url":"wss://a/b","ticket":"t","grant":"g","publicKey":"k"}"#), .ticket(url: URL(string: "wss://a/b")!, ticket: "t", grant: "g", publicKey: "k"))
        XCTAssertEqual(read(200, #"{"enabled":true,"grant":"g","publicKey":"k"}"#), .grant("g", publicKey: "k"))
        XCTAssertEqual(read(200, "<html>"), .failed)
        XCTAssertEqual(read(200, #"{"enabled":true}"#), .failed)
        for status in [401, 403, 404, 410] { XCTAssertEqual(read(status, "{}"), .refused) }
        XCTAssertEqual(read(503, "{}"), .failed)
    }

    func testKnowsAnIPadThatStreamsPictureAndSoundApart() {
        let sdp = sessionDescription("a=x-riselight-apart")
        XCTAssertTrue(StreamsApart.isSaid(in: sdp))
        XCTAssertEqual(StreamsApart.removed(from: sdp), sessionDescription())
        XCTAssertFalse(StreamsApart.isSaid(in: sessionDescription()))
    }

    func testTheMediaTokenSaysWhetherTheAppMayStreamDirectly() {
        let token = { (more: String) in MediaTokenResult(status: 200, body: Data("{\"token\":\"t\",\"wsUrl\":\"w\"\(more)}".utf8)) }
        // The browser's switch alone must not turn it on here.
        XCTAssertEqual(token(#","direct":true"#), .token(token: "t", wsUrl: "w", nursery: nil))
        XCTAssertEqual(token(#","direct":true,"directInApp":true"#), .token(token: "t", wsUrl: "w", nursery: nil, directInApp: true))
    }
}

final class DirectMemoryTests: XCTestCase {
    func testIsForOnePairingOnly() {
        var memory = DirectMemory(deviceId: "phone", home: .init(id: "leo", name: nil))
        memory.isAway = true
        XCTAssertEqual(DirectMemory(stored: memory.data, deviceId: "phone"), memory)
        XCTAssertNil(DirectMemory(stored: memory.data, deviceId: "other"))
        XCTAssertNil(DirectMemory(stored: nil, deviceId: "phone"))
        XCTAssertNil(DirectMemory(stored: Data("x".utf8), deviceId: "phone"))
        XCTAssertEqual(memory.room(for: nil)?.id, "leo")
        XCTAssertEqual(memory.room(for: "maya")?.id, "maya")
        XCTAssertNil(DirectMemory(deviceId: "phone").room(for: nil))
    }
}

final class LineBackoffTests: XCTestCase {
    func testWaitsLongerEachTimeUntilALineWasGood() {
        var backoff = LineBackoff()
        XCTAssertEqual((0 ..< 12).map { _ in backoff.wait(after: .failed).seconds }, [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 900, 900])
        backoff.wasGood()
        XCTAssertEqual(backoff.wait(after: .closed(1006)).seconds, 1)
    }

    func testComesBackAtOnceForANewTicketAndSlowlyWhenReplaced() {
        var backoff = LineBackoff()
        XCTAssertEqual(backoff.wait(after: .closed(4002)).seconds, 0.25)
        XCTAssertEqual(backoff.wait(after: .closed(4003)).seconds, 0.25)
        XCTAssertEqual(backoff.wait(after: .closed(4001)).seconds, 60)
        XCTAssertEqual(backoff.wait(after: .closed(4001)).seconds, 120)
        XCTAssertFalse(backoff.wait(after: .closed(4001)).mayHurry)
        XCTAssertEqual(backoff.wait(after: .off).seconds, 3600)
    }

    func testIsBackWithinAMinuteWhereThereIsNoLiveKit() {
        var backoff = LineBackoff()
        XCTAssertEqual((0 ..< 9).map { _ in backoff.wait(after: .failed, homeOnly: true).seconds }, [1, 2, 4, 8, 16, 32, 60, 60, 60])
        XCTAssertEqual(backoff.wait(after: .noTicket, homeOnly: true).seconds, 300)
        XCTAssertEqual(backoff.wait(after: .noTicket).seconds, 900)
    }

    func testAsksOurServerOnlyOnceTheServiceAnswers() {
        var backoff = LineBackoff()
        for _ in 0 ..< 3 {
            XCTAssertFalse(backoff.asksServiceFirst)
            backoff.askedForTicket(now: 0)
            backoff.gotTicket()
        }
        XCTAssertTrue(backoff.asksServiceFirst)
        XCTAssertFalse(backoff.service(answers: false, now: 60))
        XCTAssertFalse(backoff.service(answers: false, now: 120))
        // It is back.
        XCTAssertTrue(backoff.service(answers: true, now: 180))
        // It answers and lets nobody in.
        for _ in 0 ..< 9 { backoff.gotTicket() }
        backoff.askedForTicket(now: 200)
        XCTAssertFalse(backoff.service(answers: true, now: 260))
        XCTAssertTrue(backoff.service(answers: true, now: 500))
        // Something keeps only this question from it.
        XCTAssertFalse(backoff.service(answers: false, now: 1_000))
        XCTAssertTrue(backoff.service(answers: false, now: 1_101))
        backoff.wasGood()
        XCTAssertFalse(backoff.asksServiceFirst)

        // What the network ended says nothing about the service.
        for _ in 0 ..< 3 { backoff.gotTicket() }
        XCTAssertTrue(backoff.asksServiceFirst)
        backoff.networkChanged()
        XCTAssertFalse(backoff.asksServiceFirst)
    }
}

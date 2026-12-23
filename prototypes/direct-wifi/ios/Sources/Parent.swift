import AVFoundation
import LiveKit
import LiveKitWebRTC
import SwiftUI
import UIKit

struct Setup {
    var server = ""
    var code = ""
    var relay = false
    var hold: TimeInterval = 5
    /// Simulator runs: measure without playing through the Mac's speakers.
    var silent = false
}

func report(_ name: String, _ detail: [String: Any] = [:]) {
    var line = detail
    line["name"] = name
    line["at"] = Int(Date().timeIntervalSince1970 * 1000)
    guard let data = try? JSONSerialization.data(withJSONObject: line, options: .sortedKeys) else { return }
    print("EVENT", String(decoding: data, as: UTF8.self))
    fflush(stdout)
}

struct Api {
    let server: String
    var id = "", secret = ""

    func post(_ path: String, _ body: [String: Any]) async throws -> [String: Any] {
        var request = URLRequest(url: URL(string: "http://\(server)\(path)")!, timeoutInterval: 8)
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: body.merging(["id": id, "secret": secret]) { given, _ in given })
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.userAuthenticationRequired) }
        return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
    }
}

/// The iPhone parent: LiveKit's SDK and a direct connection of our own side by
/// side, all native, so both can keep going with the phone locked.
@MainActor
final class Parent: NSObject, ObservableObject {
    @Published var playing: Path?
    @Published var alarm = false
    @Published var lines: [String] = []

    // A second WebRTC factory: LiveKit keeps its own private. Each has its own
    // audio engine; iOS mixes them, and only one is ever turned up.
    private static let factory: LKRTCPeerConnectionFactory = {
        let factory = LKRTCPeerConnectionFactory(
            audioDeviceModuleType: .audioEngine, bypassVoiceProcessing: true,
            encoderFactory: nil, decoderFactory: LKRTCDefaultVideoDecoderFactory(), audioProcessingModule: nil
        )
        // Direct means this Wi-Fi: never a VPN's or the mobile network's address.
        let options = LKRTCPeerConnectionFactoryOptions()
        options.ignoreVPNNetworkAdapter = true
        options.ignoreCellularNetworkAdapter = true
        factory.setOptions(options)
        return factory
    }()

    private var api = Api(server: "")
    private var setup = Setup()
    private var room: Room?
    private var peer: LKRTCPeerConnection?
    private var session = ""
    private var nurseryFingerprint = ""
    private var answered = false
    private var peerSince: TimeInterval = 0
    private var directTrack: LKRTCAudioTrack?
    private var liveTrack: RemoteAudioTrack?
    private var evidence: [Path: PathEvidence] = [.direct: .init(), .livekit: .init()]
    private var mic: [Path: MicTruth] = [.direct: .init(), .livekit: .init()]
    private var chooser = PathChooser()
    private var heardAt: TimeInterval = 0
    private var retryAt: TimeInterval = 0
    private let listeners: [Path: PitchListener] = [.direct: .init(), .livekit: .init()]
    private lazy var liveTap = LiveKitTap(listeners[.livekit]!)
    private var alarmPlayer: AVAudioPlayer?
    private var heardUntil = 0.0
    private var switches: [(at: Double, to: Path)] = []
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    func start(_ setup: Setup) async {
        self.setup = setup
        #if targetEnvironment(simulator)
        SimulatorVPN.ignore()
        #endif
        chooser.hold = setup.hold
        if setup.hold < 5 { chooser.maxHold = setup.hold }
        api = Api(server: setup.server)
        do {
            let id = "ios-phone-\(Int.random(in: 1000 ... 9999))"
            let device = try await api.post("/admin/device", ["code": setup.code, "id": id, "kind": "parent", "nurseryId": "ios"])
            api.id = id
            api.secret = device["secret"] as? String ?? ""
        } catch { return note("failed", ["message": "Can't reach the Mac: \(error.localizedDescription)"]) }

        AudioManager.shared.audioSession.isAutomaticConfigurationEnabled = false
        let audio = AVAudioSession.sharedInstance()
        try? audio.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try? audio.setActive(true)
        UIApplication.shared.isIdleTimerDisabled = false
        heardAt = now
        await joinLiveKit()
        Task { while true { await tick(); try? await Task.sleep(for: .milliseconds(100)) } }
        guard setup.silent else { return }
        Task { while true { reportHeard(); try? await Task.sleep(for: .seconds(1)) } }
    }

    private func note(_ name: String, _ detail: [String: Any] = [:]) {
        report(name, detail)
        lines.insert("\(Date().formatted(date: .omitted, time: .standard)) \(name) \(detail.map { "\($0): \($1)" }.joined(separator: ", "))", at: 0)
        lines = Array(lines.prefix(40))
    }

    // MARK: LiveKit

    private func joinLiveKit() async {
        do {
            let answer = try await api.post("/token", ["purpose": "audio"])
            let next = Room(delegate: self)
            room = next
            try await next.connect(url: answer["wsUrl"] as? String ?? "", token: answer["token"] as? String ?? "", connectOptions: ConnectOptions(autoSubscribe: false))
            note("livekit-joined")
            subscribe()
        } catch {
            note("livekit-failed", ["message": error.localizedDescription])
            room = nil
            try? await Task.sleep(for: .seconds(1))
            Task { await joinLiveKit() }
        }
    }

    private func subscribe() {
        guard let room else { return }
        for participant in room.remoteParticipants.values {
            for case let publication as RemoteTrackPublication in participant.audioTracks where !publication.isSubscribed {
                Task { try? await publication.set(subscribed: true) }
            }
        }
    }

    // MARK: Direct

    private func connectDirect() async {
        guard peer == nil, let room, !room.remoteParticipants.isEmpty else { return }
        let configuration = LKRTCConfiguration()
        configuration.iceServers = []
        configuration.sdpSemantics = .unifiedPlan
        configuration.bundlePolicy = .maxBundle
        configuration.certificate = LKRTCCertificate.generate(withParams: ["name": "ECDSA", "expires": 100_000])
        let none = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let peer = Self.factory.peerConnection(with: configuration, constraints: none, delegate: self) else { return }
        self.peer = peer
        peerSince = now
        answered = false
        let mine = UUID().uuidString.lowercased()
        session = mine
        let health = peer.dataChannel(forLabel: "health", configuration: LKRTCDataChannelConfiguration())
        health?.delegate = self
        self.health = health
        let receiveOnly = LKRTCRtpTransceiverInit()
        receiveOnly.direction = .recvOnly
        peer.addTransceiver(of: .audio, init: receiveOnly)
        do {
            let offer = try await peer.offer(for: none)
            try await peer.setLocalDescription(offer)
            for _ in 0 ..< 50 where peer.iceGatheringState != .complete { try await Task.sleep(for: .milliseconds(20)) }
            let sdp = peer.localDescription?.sdp ?? ""
            let direct = try await api.post("/direct", ["fingerprint": Self.fingerprint(sdp)])
            nurseryFingerprint = direct["nurseryFingerprint"] as? String ?? ""
            let message: [String: Any] = ["type": "offer", "session": mine, "sdp": sdp, "grant": direct["grant"] ?? "", "video": false, "relay": setup.relay]
            note("direct-offer", ["session": mine, "addresses": sdp.components(separatedBy: "a=candidate").count - 1])
            for _ in 0 ..< 5 where session == mine && !answered {
                try await room.localParticipant.publish(data: JSONSerialization.data(withJSONObject: message), options: DataPublishOptions(topic: "direct", reliable: true))
                try await Task.sleep(for: .milliseconds(500))
            }
        } catch { note("direct-failed", ["message": error.localizedDescription]) }
    }

    private var health: LKRTCDataChannel?

    private static func fingerprint(_ sdp: String) -> String {
        sdp.components(separatedBy: "\r\n").first { $0.hasPrefix("a=fingerprint:sha-256 ") }?.replacingOccurrences(of: "a=fingerprint:sha-256 ", with: "").uppercased() ?? ""
    }

    private func answer(_ message: [String: Any]) async {
        guard message["session"] as? String == session, let peer, !answered, var sdp = message["sdp"] as? String else { return }
        answered = true
        guard Self.fingerprint(sdp) == nurseryFingerprint else { return closeDirect("not our nursery") }
        do {
            if setup.relay { sdp = try await api.post("/relay-sdp", ["session": session, "side": "answer", "sdp": sdp])["sdp"] as? String ?? sdp }
            try await peer.setRemoteDescription(LKRTCSessionDescription(type: .answer, sdp: sdp))
            guard let track = peer.transceivers.first(where: { $0.mediaType == .audio })?.receiver.track as? LKRTCAudioTrack else { return }
            directTrack = track
            track.add(listeners[.direct]!)
            applyVolume()
        } catch { note("direct-failed", ["message": error.localizedDescription]) }
    }

    private func closeDirect(_ reason: String) {
        guard let old = peer else { return }
        peer = nil
        directTrack = nil
        health = nil
        session = ""
        evidence[.direct] = .init()
        mic[.direct] = .init()
        // Closing waits on WebRTC's own threads; never on the main one.
        nonisolated(unsafe) let closing = old
        DispatchQueue.global().async { closing.close() }
        note("direct-closed", ["reason": reason])
    }

    // MARK: Ten times a second

    private static func totals(_ report: LKRTCStatisticsReport?) -> (Double, Double)? {
        guard let values = report?.statistics.values.first(where: { $0.type == "inbound-rtp" })?.values else { return nil }
        func number(_ key: String) -> Double { (values[key] as? NSNumber)?.doubleValue ?? 0 }
        return (number("packetsReceived"), number("totalSamplesReceived") - number("concealedSamples"))
    }

    private func tick() async {
        if let peer {
            let report = await withCheckedContinuation { done in peer.statistics { done.resume(returning: $0) } }
            if let (packets, real) = Self.totals(report) { evidence[.direct]!.sample(now, packets: packets, real: real) }
        }
        // LiveKit's own statistics come once a second at best, too slow to
        // choose by, so its freshness is judged there with a longer limit.
        if let sample = liveSample { evidence[.livekit]!.sample(now, packets: sample.0, real: sample.1) }

        let at = now
        if chooser.update(at, direct: evidence[.direct]!, livekit: liveEvidence(at)) {
            playing = chooser.active
            switches.append((Date().timeIntervalSince1970 * 1000, chooser.active!))
            note("path", ["to": chooser.active!.rawValue])
        }
        applyVolume()
        let last = max(peerSince, evidence[.direct]!.lastArrival ?? 0)
        if peer != nil, at - last > 4 { closeDirect("no sound"); retryAt = at + 1 }
        if peer == nil, at > retryAt { retryAt = at + 5; Task { await connectDirect() } }

        let active = chooser.active
        let arriving = active == .direct ? evidence[.direct]!.fresh(at) : active == .livekit && liveEvidence(at).fresh(at)
        if arriving, mic[active!]!.ok(at) {
            heardAt = at
            if alarm { alarm = false; alarmPlayer?.stop(); note("cleared") }
        } else if !alarm, at - heardAt >= 30 {
            alarm = true
            note("alarm")
            soundAlarm()
        }
    }

    private var liveSample: (Double, Double)?
    private func liveEvidence(_ at: TimeInterval) -> PathEvidence {
        // Between its reports, LiveKit counts as fresh while reports keep growing.
        var copy = evidence[.livekit]!
        if let last = copy.lastArrival, at - last < 2.5, liveTrack != nil { copy.stretched(to: at) }
        return copy
    }

    private func applyVolume() {
        let muted = setup.silent || alarm
        directTrack?.source.volume = !muted && chooser.active == .direct ? 1 : 0
        let live: Double = !muted && chooser.active == .livekit ? 1 : 0
        if let liveTrack, liveTrack.volume != live { liveTrack.volume = live }
    }

    private func soundAlarm() {
        guard !setup.silent else { return }
        // 0.4 s on, 0.4 s off, as a WAV made here.
        let rate = 16000, count = 12800
        var data = Data()
        func add<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        data.append(contentsOf: "RIFF".utf8); add(UInt32(36 + count * 2)); data.append(contentsOf: "WAVEfmt ".utf8)
        add(UInt32(16)); add(UInt16(1)); add(UInt16(1)); add(UInt32(rate)); add(UInt32(rate * 2)); add(UInt16(2)); add(UInt16(16))
        data.append(contentsOf: "data".utf8); add(UInt32(count * 2))
        for i in 0 ..< count { add(Int16(i < 6400 ? sin(Double(i) * 2 * .pi * 880 / Double(rate)) * 16000 : 0)) }
        alarmPlayer = try? AVAudioPlayer(data: data)
        alarmPlayer?.numberOfLoops = -1
        alarmPlayer?.play()
    }

    /// What was decoded on the path being played, for the script to judge.
    private func reportHeard() {
        let to = Date().timeIntervalSince1970 * 1000 - 200
        let samples = [Path.direct, .livekit].flatMap { path in
            listeners[path]!.take(from: heardUntil, to: to).filter { sample in (switches.last { $0.at <= sample.at })?.to == path }
        }
        heardUntil = to
        report("heard", ["samples": samples.map { [Int($0.at), $0.slot] }, "directBuffers": listeners[.direct]!.buffers])
    }
}

extension Parent: RoomDelegate, TrackDelegate {
    nonisolated func room(_: Room, participant _: RemoteParticipant, didPublishTrack _: RemoteTrackPublication) { Task { @MainActor in subscribe() } }
    nonisolated func room(_: Room, participantDidConnect _: RemoteParticipant) { Task { @MainActor in subscribe() } }
    nonisolated func room(_: Room, participant _: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        guard let track = publication.track as? RemoteAudioTrack else { return }
        Task { @MainActor in
            liveTrack = track
            track.add(audioRenderer: liveTap)
            track.add(delegate: self)
            await track.set(reportStatistics: true)
            note("livekit-audio")
        }
    }
    nonisolated func room(_: Room, participant _: RemoteParticipant?, didReceiveData data: Data, forTopic topic: String, encryptionType _: EncryptionType) {
        guard let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        nonisolated(unsafe) let received = message
        Task { @MainActor in
            if topic == "mic" { mic[.livekit]!.beat(now, level: received["level"] as? Double ?? 0, live: received["live"] as? Bool ?? false) }
            else if received["type"] as? String == "answer" { await answer(received) }
            else if received["type"] as? String == "refused-direct" { closeDirect(received["reason"] as? String ?? "refused") }
        }
    }
    nonisolated func room(_ room: Room, didDisconnectWithError _: LiveKitError?) {
        Task { @MainActor in
            guard room === self.room else { return }
            self.room = nil
            liveTrack = nil
            liveSample = nil
            note("livekit-lost")
            await joinLiveKit()
        }
    }
    nonisolated func track(_: Track, didUpdateStatistics statistics: TrackStatistics, simulcastStatistics _: [VideoCodec: TrackStatistics]) {
        guard let inbound = statistics.inboundRtpStream.first else { return }
        let sample = (Double(inbound.packetsReceived ?? 0), Double(inbound.totalSamplesReceived ?? 0) - Double(inbound.concealedSamples ?? 0))
        Task { @MainActor in liveSample = sample }
    }
}

extension Parent: LKRTCPeerConnectionDelegate, LKRTCDataChannelDelegate {
    nonisolated func peerConnection(_: LKRTCPeerConnection, didChange _: LKRTCSignalingState) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didAdd _: LKRTCMediaStream) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didRemove _: LKRTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_: LKRTCPeerConnection) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didChange state: LKRTCIceConnectionState) { report("direct-state", ["state": state.rawValue]) }
    nonisolated func peerConnection(_: LKRTCPeerConnection, didChange _: LKRTCIceGatheringState) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didGenerate _: LKRTCIceCandidate) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didRemove _: [LKRTCIceCandidate]) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didOpen _: LKRTCDataChannel) {}
    nonisolated func dataChannelDidChangeState(_: LKRTCDataChannel) {}
    nonisolated func dataChannel(_: LKRTCDataChannel, didReceiveMessageWith buffer: LKRTCDataBuffer) {
        guard let message = try? JSONSerialization.jsonObject(with: buffer.data) as? [String: Any], message["type"] as? String == "mic" else { return }
        let level = message["level"] as? Double ?? 0, live = message["live"] as? Bool ?? false
        Task { @MainActor in mic[.direct]!.beat(now, level: level, live: live) }
    }
}

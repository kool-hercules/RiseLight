import AVFAudio
import Foundation
import LiveKitWebRTC
import MonitorCore

/// The phone's side of one direct connection to one nursery, for its sound only:
/// the picture is the web view's, on a connection of its own. Used once: a new
/// attempt is a new link. Like utils/direct/phone.ts.
@MainActor
final class DirectLink: NSObject {
    /// `unreachable`: the iPad answered, or this phone has no Wi-Fi to offer, and no connection came of it.
    enum End { case failed, unreachable, full, off, oldNursery, grantRefused }

    /// What has arrived so far.
    struct Counts {
        let packets: UInt64
        let bytes: UInt64
        /// Decoded from what arrived, without what was made up.
        let samples: UInt64
        /// All that was asked for by the audio engine, made up or not.
        let pulled: UInt64
    }

    let session = UUID().uuidString.lowercased()
    /// At most once, and not after `close()`.
    var onEnd: ((End) -> Void)?
    /// It can be told whether to play.
    var onReady: (() -> Void)?
    /// A parent talks to the room, or stopped: what arrives meanwhile isn't its sound.
    var onTalk: (() -> Void)?
    var talk: NurseryTalk { talkSaid.talk.said(ProcessInfo.processInfo.systemUptime - talkSaid.at) }
    private var talkSaid: (talk: NurseryTalk, at: TimeInterval) = (.nobody, 0)
    /// The iPad's address, before anything is sent to it.
    var onAddress: ((_ host: String, _ port: UInt16) -> Void)?

    private let nurseryId: String
    private let line: DirectLine
    private let identity: DirectIdentity
    private let renderer: MeterRenderer
    private var peer: LKRTCPeerConnection?
    private var channel: LKRTCDataChannel?
    private var receiver: LKRTCRtpReceiver?
    /// Kept: WebRTC makes a new object each time it is asked, and one that is let go
    /// takes the renderer it was given with it.
    private var track: LKRTCAudioTrack?
    private var isOver = false
    private var isAnswered = false
    private var isMetered = false
    private var work: [Task<Void, Never>] = []

    init(nurseryId: String, line: DirectLine, identity: DirectIdentity, meter: BoostMeter) {
        self.nurseryId = nurseryId
        self.line = line
        self.identity = identity
        renderer = MeterRenderer(meter: meter)
        super.init()
        work.append(Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(HomePath.linkLimit * 1e9))
            guard !Task.isCancelled, let self, !self.isConnected else { return }
            self.end(self.isAnswered ? .unreachable : .failed)
        })
        work.append(Task { [weak self] in await self?.start() })
    }

    private var isConnected = false

    func heard(_ message: LineMessage) {
        guard !isOver else { return }
        switch message {
        case let .answer(session, sdp, grant) where session == self.session:
            Task { await accept(sdp, grant: grant) }
        case let .refused(session, reason) where session == self.session:
            end(reason == "grant" ? .grantRefused : reason == "full" ? .full : .failed)
        case let .bye(session) where session == self.session:
            end(.failed)
        default:
            break
        }
    }

    func close() {
        guard !isOver else { return }
        isOver = true
        work.forEach { $0.cancel() }
        line.forgetOffer()
        say(DirectMessage.bye())
        line.send(DirectMessage.bye(session: session))
        let (peer, track, renderer) = (peer, track, renderer)
        self.peer = nil
        receiver = nil
        self.track = nil
        channel = nil
        DirectEngine.queue.async {
            track?.source.volume = 0
            track?.remove(renderer)
            peer?.close()
        }
    }

    private func end(_ why: End) {
        guard !isOver else { return }
        close()
        onEnd?(why)
    }

    // MARK: - Playing

    /// Nil volume: not the path that plays, so neither heard nor measured.
    func play(volume: Double?) {
        guard let track else { return }
        let renderer = renderer
        let meter = (volume != nil) != isMetered ? volume != nil : nil
        isMetered = volume != nil
        DirectEngine.queue.async {
            if meter == true { track.add(renderer) }
            if meter == false { track.remove(renderer) }
            track.source.volume = volume ?? 0
        }
    }

    /// Makes sure that the meter gets the sound.
    func reattachMeter() {
        guard isMetered, let track else { return }
        let renderer = renderer
        DirectEngine.queue.async {
            track.remove(renderer)
            track.add(renderer)
        }
    }

    func count(_ answer: @escaping @MainActor (Counts?) -> Void) {
        guard let peer, let receiver else { return answer(nil) }
        DirectEngine.queue.async {
            peer.statistics(for: receiver) { report in
                let values = report.statistics.values.first { $0.type == "inbound-rtp" }?.values
                let number = { (name: String) in (values?[name] as? NSNumber)?.uint64Value ?? 0 }
                let pulled = number("totalSamplesReceived")
                let counts = values.map { _ in
                    Counts(packets: number("packetsReceived"), bytes: number("bytesReceived"), samples: pulled - min(pulled, number("concealedSamples")), pulled: pulled)
                }
                DispatchQueue.main.async { MainActor.assumeIsolated { answer(counts) } }
            }
        }
    }

    private func talking(_ talk: NurseryTalk) {
        guard !isOver else { return }
        let isNews = talk != talkSaid.talk
        talkSaid = (talk, ProcessInfo.processInfo.systemUptime)
        if isNews { onTalk?() }
    }

    // MARK: - Setting up

    private func start() async {
        do {
            let own = try await identity.get()
            guard !isOver else { return }
            guard let made = await makeOffer(own.certificate) else { return end(.failed) }
            guard !isOver else {
                DirectEngine.queue.async { made.peer.close() }
                return
            }
            (peer, channel, receiver) = (made.peer, made.channel, made.receiver)
            track = made.receiver?.track as? LKRTCAudioTrack
            onReady?()
            let sdp = HomeAddresses.only(in: made.sdp)
            // Without Wi-Fi there is nothing to offer.
            guard HomeAddresses.hasAny(in: sdp) else { return end(.unreachable) }
            // Each with the grant that holds now: access may change while we ask.
            while !isOver, !isAnswered {
                line.offer(DirectMessage.offer(session: session, sdp: sdp, grant: try await identity.get().grant))
                try await Task.sleep(nanoseconds: 1_000_000_000)
            }
        } catch DirectIdentity.Problem.off {
            end(.off)
        } catch {
            end(.failed)
        }
    }

    private struct Made {
        let peer: LKRTCPeerConnection
        let channel: LKRTCDataChannel?
        let receiver: LKRTCRtpReceiver?
        let sdp: String
    }

    private func makeOffer(_ certificate: LKRTCCertificate) async -> Made? {
        await withCheckedContinuation { continuation in
            DirectEngine.queue.async { [self] in
                guard let peer = DirectEngine.connection(with: certificate, delegate: self) else { return continuation.resume(returning: nil) }
                let channel = peer.dataChannel(forLabel: "link", configuration: LKRTCDataChannelConfiguration())
                channel?.delegate = self
                let wanted = LKRTCRtpTransceiverInit()
                wanted.direction = .recvOnly
                let receiver = peer.addTransceiver(of: .audio, init: wanted)?.receiver
                peer.setLocalDescriptionWithCompletionHandler { error in
                    // Its addresses take moments to find on one network.
                    func finish(_ tries: Int) {
                        DirectEngine.queue.asyncAfter(deadline: .now() + 0.02) {
                            if error == nil, peer.iceGatheringState != .complete, tries > 0 { return finish(tries - 1) }
                            guard error == nil, let sdp = peer.localDescription?.sdp else {
                                peer.close()
                                return continuation.resume(returning: nil)
                            }
                            continuation.resume(returning: Made(peer: peer, channel: channel, receiver: receiver, sdp: sdp))
                        }
                    }
                    finish(50)
                }
            }
        }
    }

    private func accept(_ sdp: String, grant: String) async {
        guard !isAnswered, let peer else { return }
        isAnswered = true
        guard let own = try? await identity.get(), !isOver else { return end(.failed) }
        // Whoever carried this could have answered in the iPad's place.
        guard DirectGrant.vouches(grant, forNursery: nurseryId, sdp: sdp, publicKey: own.publicKey, now: own.now, verify: DirectGrant.verifySignature) else { return end(.failed) }
        guard StreamsApart.isSaid(in: sdp) else { return end(.oldNursery) }
        identity.accepted()
        let remote = HomeAddresses.only(in: StreamsApart.removed(from: sdp))
        if let (host, port) = HomeAddresses.firstEndpoint(in: remote) { onAddress?(host, port) }
        DirectEngine.queue.async {
            peer.setRemoteDescription(LKRTCSessionDescription(type: .answer, sdp: remote)) { [weak self] error in
                guard error != nil else { return }
                Task { @MainActor in self?.end(.failed) }
            }
        }
    }

    private func connected() {
        guard !isOver, !isConnected, let peer else { return }
        isConnected = true
        DirectEngine.queue.async {
            peer.statistics { [weak self] report in
                let all = report.statistics
                let route = all.values.first { $0.type == "transport" }?.values["selectedCandidatePairId"] as? String
                let pair = route.flatMap { all[$0] }?.values
                let end = { (name: String) in (pair?[name] as? String).flatMap { all[$0] }?.values }
                let (local, remote) = (end("localCandidateId"), end("remoteCandidateId"))
                let isRelayed = [local, remote].contains { $0?["candidateType"] as? String == "relay" }
                guard isRelayed || !HomeAddresses.staysHome(local: local?["address"] as? String, remote: remote?["address"] as? String) else { return }
                Task { @MainActor in self?.end(.unreachable) }
            }
        }
    }

    // MARK: - On the connection itself

    private func say(_ message: String) {
        guard let channel else { return }
        DirectEngine.queue.async {
            guard channel.readyState == .open else { return }
            _ = channel.sendData(LKRTCDataBuffer(data: Data(message.utf8), isBinary: false))
        }
    }

    /// The iPad drops a phone it hasn't heard from for ten seconds, and one whose
    /// grant has run out.
    private func channelOpened() {
        guard !isOver else { return }
        work.append(Task { [weak self] in
            for second in 1... {
                guard !Task.isCancelled, let self, !self.isOver else { return }
                self.say(DirectMessage.here)
                if second % 3600 == 0, let own = try? await self.identity.get() { self.say(DirectMessage.grant(own.grant)) }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        })
    }
}

extension DirectLink: LKRTCPeerConnectionDelegate {
    nonisolated func peerConnection(_: LKRTCPeerConnection, didChange newState: LKRTCPeerConnectionState) {
        Task { @MainActor in
            if newState == .failed { self.end(.unreachable) }
            if newState == .connected { self.connected() }
        }
    }

    nonisolated func peerConnection(_: LKRTCPeerConnection, didChange _: LKRTCSignalingState) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didAdd _: LKRTCMediaStream) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didRemove _: LKRTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_: LKRTCPeerConnection) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didChange _: LKRTCIceConnectionState) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didChange _: LKRTCIceGatheringState) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didGenerate _: LKRTCIceCandidate) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didRemove _: [LKRTCIceCandidate]) {}
    nonisolated func peerConnection(_: LKRTCPeerConnection, didOpen _: LKRTCDataChannel) {}
}

extension DirectLink: LKRTCDataChannelDelegate {
    nonisolated func dataChannelDidChangeState(_ dataChannel: LKRTCDataChannel) {
        guard dataChannel.readyState == .open else { return }
        Task { @MainActor in self.channelOpened() }
    }

    nonisolated func dataChannel(_: LKRTCDataChannel, didReceiveMessageWith buffer: LKRTCDataBuffer) {
        if isGoodbye(buffer.data) {
            Task { @MainActor in self.end(.failed) }
        } else if let talk = NurseryTalk(buffer.data) {
            // In the order they came, so that the last one holds.
            DispatchQueue.main.async { MainActor.assumeIsolated { self.talking(talk) } }
        }
    }
}

/// Hands the room's meter what WebRTC decoded, before any volume.
private final class MeterRenderer: NSObject, LKRTCAudioRenderer {
    private let meter: BoostMeter
    init(meter: BoostMeter) { self.meter = meter }
    func render(pcmBuffer: AVAudioPCMBuffer) { meter.render(pcmBuffer: pcmBuffer) }
}

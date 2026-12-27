import Foundation
import LiveKitWebRTC
import MonitorCore

/// WebRTC for sound that comes straight from the iPad, from the library LiveKit
/// already brings along. LiveKit keeps its own factory to itself, so this is a
/// second one with an audio engine of its own. Nothing here exists until direct
/// streaming is first used.
enum DirectEngine {
    /// WebRTC's calls wait for its own threads, so none is made on the main one.
    static let queue = DispatchQueue(label: "com.riselight.app.direct")

    /// Only on `queue`.
    private static let factory: LKRTCPeerConnectionFactory = {
        LKRTCInitializeSSL()
        let factory = LKRTCPeerConnectionFactory(
            audioDeviceModuleType: .audioEngine, bypassVoiceProcessing: false,
            encoderFactory: nil, decoderFactory: nil, audioProcessingModule: nil
        )
        // It only ever plays: the microphone is never opened.
        _ = factory.audioDeviceModule.setEngineAvailability(.init(isInputAvailable: false, isOutputAvailable: true))
        isMade = true
        return factory
    }()
    private nonisolated(unsafe) static var isMade = false

    struct Certificate {
        let value: LKRTCCertificate
        let fingerprint: String
    }

    /// No servers to ask for other addresses: only this network's.
    static func connection(with certificate: LKRTCCertificate, delegate: LKRTCPeerConnectionDelegate?) -> LKRTCPeerConnection? {
        dispatchPrecondition(condition: .onQueue(queue))
        let configuration = LKRTCConfiguration()
        configuration.iceServers = []
        configuration.sdpSemantics = .unifiedPlan
        configuration.bundlePolicy = .maxBundle
        configuration.tcpCandidatePolicy = .disabled
        configuration.certificate = certificate
        return factory.peerConnection(with: configuration, constraints: noConstraints, delegate: delegate)
    }

    static var noConstraints: LKRTCMediaConstraints { LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil) }

    /// One for as long as the app runs. Its fingerprint is only in a description.
    static func makeCertificate() async -> Certificate? {
        await withCheckedContinuation { continuation in
            queue.async {
                guard let value = LKRTCCertificate.generate(withParams: ["name": "ECDSA"]),
                      let probe = connection(with: value, delegate: nil) else { return continuation.resume(returning: nil) }
                _ = probe.dataChannel(forLabel: "probe", configuration: LKRTCDataChannelConfiguration())
                probe.offer(for: noConstraints) { offer, _ in
                    let fingerprint = offer.flatMap { DirectGrant.fingerprint(in: $0.sdp) }
                    queue.async { probe.close() }
                    continuation.resume(returning: fingerprint.map { Certificate(value: value, fingerprint: $0) })
                }
            }
        }
    }

    /// Replaces an audio engine that stopped, for every room it plays.
    static func restart() {
        queue.async {
            guard isMade else { return }
            _ = factory.audioDeviceModule.setEngineAvailability(.init(isInputAvailable: false, isOutputAvailable: false))
            _ = factory.audioDeviceModule.setEngineAvailability(.init(isInputAvailable: false, isOutputAvailable: true))
        }
    }
}

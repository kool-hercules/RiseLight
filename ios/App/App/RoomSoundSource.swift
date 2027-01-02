import Foundation
import LiveKit
import MonitorCore

// Where one room's sound comes from. `RoomMonitor` knows nothing else about how
// it gets here, so another way of carrying it (straight over the home Wi-Fi,
// say) only has to provide this. Like utils/roomSource.ts for the picture.

/// What can be said about a room's sound at one moment.
struct SoundReading {
    /// The nursery's device is there, whether or not it sends anything.
    var nurseryPresent = false
    var microphonePublished = false
    /// This phone receives the microphone.
    var microphoneSubscribed = false
    /// Some microphone that is there didn't come when asked for.
    var hasUnsubscribed = false
    /// Switched off in the nursery.
    var microphoneMuted = false
    /// The server gets nothing from the nursery either.
    var isCutOff = false
    /// Asking for the sound afresh could help: it is on and subscribed, and
    /// nobody says that the nursery itself is cut off.
    var canArrive = false
    /// A parent talks to the room, and its iPad sends something else instead of its sound.
    var talk = NurseryTalk.nobody
    /// Bytes of encoded sound so far, by stream.
    var received: [String: UInt64] = [:]
}

enum SoundSourceEvent {
    case connected
    case reconnecting
    /// Ended for good, and not by `leave()`.
    case lost
    /// Something in `reading` may have changed.
    case changed
}

/// The sound of one room. Used once: a reconnect makes a new one. It hands every
/// decoded buffer to the room's `BoostMeter`, before any volume or mute.
@MainActor
protocol RoomSoundSource: AnyObject {
    /// Nothing is reported after `leave()`.
    var onEvent: ((SoundSourceEvent) -> Void)? { get set }
    var reading: SoundReading { get }
    func join() async throws
    /// Finished once the room has been left; it counts as left at once.
    @discardableResult func leave() -> Task<Void, Never>
    /// Not heard from now on, though leaving takes a moment.
    func silence()
    func play(gain: Double, muted: Bool)
    /// Asks for the nursery's microphone.
    func subscribe()
    /// For a microphone that is there but didn't come when asked for.
    func resubscribe()
    /// Makes sure that the meter gets the sound.
    func reattachMeter()
    /// Whether an audio engine other than LiveKit's plays it now; nil if LiveKit's does.
    var isPlaying: Bool? { get }
    /// It is connected and nothing arrives. True if it sees to that by itself;
    /// otherwise a new source may help.
    func rejoin() -> Bool
    /// Another network, or the app was opened.
    func networkChanged()
    /// What iOS says about the home network, for a family that has nothing else.
    func localNetworkIs(_ answer: HomePath.LocalNetwork)
}

extension RoomSoundSource {
    var isPlaying: Bool? { nil }
    func rejoin() -> Bool { false }
    func networkChanged() {}
    func localNetworkIs(_: HomePath.LocalNetwork) {}
}

/// A nursery's room on a LiveKit server.
@MainActor
final class LiveKitSoundSource: NSObject, RoomSoundSource {
    var onEvent: ((SoundSourceEvent) -> Void)?
    private let url: String
    private let token: String
    private let meter: BoostMeter
    private lazy var room = Room(delegate: self)
    private var hasLeft = false
    private var talkBeat = TalkBeat()

    init(url: String, token: String, meter: BoostMeter) {
        self.url = url
        self.token = token
        self.meter = meter
    }

    func join() async throws {
        try await room.connect(
            url: url,
            token: token,
            connectOptions: ConnectOptions(autoSubscribe: false),
            roomOptions: RoomOptions(adaptiveStream: false, dynacast: false, reportRemoteTrackStatistics: true)
        )
        refusePictures()
    }

    func leave() -> Task<Void, Never> {
        hasLeft = true
        return Task { await room.disconnect() }
    }

    /// The nursery to play. With a stale connection still in the room, the
    /// newest one that publishes audio, picked the same way on every call
    /// (the participants dictionary has no order).
    private var nursery: RemoteParticipant? {
        let nurseries = room.remoteParticipants.values
            .filter { isNurseryMetadata($0.metadata) }
            .sorted { ($0.joinedAt ?? .distantPast, $0.identity?.stringValue ?? "") > ($1.joinedAt ?? .distantPast, $1.identity?.stringValue ?? "") }
        return nurseries.first { !$0.audioTracks.isEmpty } ?? nurseries.first
    }

    var reading: SoundReading {
        guard let nursery else { return SoundReading() }
        let microphone = nursery.audioTracks.first { $0.track != nil } ?? nursery.audioTracks.first
        var received: [String: UInt64] = [:]
        for publication in nursery.audioTracks {
            // LiveKit refreshes these once a second.
            received[publication.sid.stringValue] = publication.track?.statistics?.inboundRtpStream.first?.bytesReceived
        }
        return SoundReading(
            nurseryPresent: true,
            microphonePublished: microphone != nil,
            microphoneSubscribed: microphone?.track != nil,
            hasUnsubscribed: nursery.audioTracks.contains { $0 is RemoteTrackPublication && $0.track == nil },
            microphoneMuted: microphone?.isMuted ?? false,
            isCutOff: nursery.connectionQuality == .lost,
            // `.lost` is the server saying that it gets nothing from the nursery
            // either, which rejoining from here can't change. It doesn't always
            // know (a republished microphone looks fine).
            canArrive: nursery.audioTracks.contains { $0.track != nil && !$0.isMuted } && nursery.connectionQuality != .lost,
            talk: talkBeat.look(nursery.attributes, now: ProcessInfo.processInfo.systemUptime),
            received: received
        )
    }

    /// To LiveKit's SDK a track it was never asked about is a wanted one: when it
    /// resumes a connection, it asks the server for those too. The picture would then
    /// come along, just when reception is weak. Said once, a refusal holds for as long
    /// as the track is published.
    private func refusePictures() {
        for participant in room.remoteParticipants.values {
            for case let publication as RemoteTrackPublication in participant.trackPublications.values where publication.kind != .audio {
                Task { try? await publication.set(subscribed: false) }
            }
        }
    }

    func subscribe() {
        guard let nursery else { return }
        for case let publication as RemoteTrackPublication in nursery.audioTracks where !publication.isSubscribed {
            Task { try? await publication.set(subscribed: true) }
        }
    }

    /// LiveKit ignores a repeated subscribe request, so this toggles it.
    func resubscribe() {
        for case let publication as RemoteTrackPublication in nursery?.audioTracks ?? [] where publication.track == nil {
            Task {
                try? await publication.set(subscribed: false)
                try? await publication.set(subscribed: true)
            }
        }
    }

    func play(gain: Double, muted: Bool) {
        let measured = nursery
        for participant in room.remoteParticipants.values {
            let isNursery = participant === measured
            for publication in participant.audioTracks {
                guard let track = publication.track as? RemoteAudioTrack else { continue }
                // Only the nursery that plays is boosted, and it alone drives
                // the clip guard: anything else (a stale connection) plays as
                // sent, so it can neither clip nor hold the gain down.
                // Idempotent: renderers are a set.
                if isNursery {
                    track.add(audioRenderer: meter)
                } else {
                    track.remove(audioRenderer: meter)
                }
                track.volume = muted ? 0 : (isNursery ? gain : 1)
            }
        }
    }

    func reattachMeter() {
        for publication in nursery?.audioTracks ?? [] {
            (publication.track as? RemoteAudioTrack)?.add(audioRenderer: meter)
        }
    }

    func silence() {
        for participant in room.remoteParticipants.values {
            for publication in participant.audioTracks {
                guard let track = publication.track as? RemoteAudioTrack else { continue }
                track.remove(audioRenderer: meter)
                track.volume = 0
            }
        }
    }

    private func report(_ event: SoundSourceEvent) {
        guard !hasLeft else {
            // A subscription that was still arriving when the room was left.
            if case .changed = event { silence() }
            return
        }
        // Perhaps about a new track. After a full reconnect all of them are new, and
        // only `.connected` says so.
        refusePictures()
        onEvent?(event)
    }
}

extension LiveKitSoundSource: RoomDelegate {
    nonisolated func room(_: Room, didUpdateConnectionState connectionState: ConnectionState, from _: ConnectionState) {
        Task { @MainActor in
            switch connectionState {
            case .reconnecting: self.report(.reconnecting)
            case .connected: self.report(.connected)
            default: break
            }
        }
    }

    nonisolated func room(_: Room, didDisconnectWithError _: LiveKitError?) {
        // Not asked for: LiveKit gave up resuming, the room was rotated
        // (revocation), or the server went away.
        Task { @MainActor in self.report(.lost) }
    }

    nonisolated func room(_: Room, participantDidConnect _: RemoteParticipant) {
        Task { @MainActor in self.report(.changed) }
    }

    nonisolated func room(_: Room, participantDidDisconnect _: RemoteParticipant) {
        Task { @MainActor in self.report(.changed) }
    }

    nonisolated func room(_: Room, participant _: Participant, didUpdateMetadata _: String?) {
        Task { @MainActor in self.report(.changed) }
    }

    /// Somebody talks to the room, or stopped.
    nonisolated func room(_: Room, participant _: Participant, didUpdateAttributes _: [String: String]) {
        Task { @MainActor in self.report(.changed) }
    }

    nonisolated func room(_: Room, participant _: RemoteParticipant, didPublishTrack _: RemoteTrackPublication) {
        Task { @MainActor in self.report(.changed) }
    }

    nonisolated func room(_: Room, participant _: RemoteParticipant, didUnpublishTrack _: RemoteTrackPublication) {
        Task { @MainActor in self.report(.changed) }
    }

    nonisolated func room(_: Room, participant _: RemoteParticipant, didSubscribeTrack _: RemoteTrackPublication) {
        Task { @MainActor in self.report(.changed) }
    }
}

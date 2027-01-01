import Foundation

/// Proof that a room's sound is really reaching this phone, rather than that a
/// connection for it exists. Knows nothing about the connection: whatever
/// carries the sound reports two plain facts about once a second, how much
/// audio has arrived and how loud it decoded.
///
/// Neither fact is enough alone. A connection can stay up while nothing arrives
/// (and the phone goes on decoding made-up audio then), and audio can keep
/// arriving from a microphone that is dead, as encoded silence.
public struct SoundEvidence: Equatable {
    /// How long audio may pause before it counts as stopped. A nursery that
    /// sends less in silence (Opus DTX, builds before 2026-12-22) still sends
    /// about four packets a second.
    public static let arrivalWindow: TimeInterval = 3
    /// How long only digital silence may arrive before the microphone counts as
    /// dead. Longer than `arrivalWindow`: it is a judgement about loudness.
    public static let microphoneWindow: TimeInterval = 10
    /// The RMS level (1 is full scale) that a live microphone exceeds even in a
    /// silent room, -102 dBFS. A dead one sends zeros, which Opus decodes to
    /// -106 dBFS or less, not always exact zeros. Noise like that of the
    /// quietest nursery measured (an iPad without automatic gain, peaking near
    /// -76 dBFS) decodes to about -91, or -95 with DTX.
    public static let microphoneFloor = 7.9e-6

    /// Bytes at the last look, by stream. Kept for streams that went away: one
    /// that returns with the count it left with has delivered nothing.
    private var received: [String: UInt64] = [:]
    private var lastArrival: TimeInterval?
    /// When it last arrived louder than digital silence, on this connection.
    public private(set) var lastLiveSound: TimeInterval?
    /// Since when everything that arrived was decoded, and was digital silence.
    private var silentSince: TimeInterval?
    private var looked: TimeInterval = 0

    public init() {}

    /// One look at the sound, at `now` (any monotonic clock, in seconds).
    /// - Parameters:
    ///   - received: bytes of encoded audio that have arrived so far, by stream
    ///     (any name that stays the same). Only a stream's own growth counts; a
    ///     smaller number means it started over and proves nothing yet.
    ///   - level: RMS of what was decoded since the last look, before any
    ///     volume or mute on this phone; nil if nothing was decoded.
    public mutating func record(received: [String: UInt64], level: Double?, now: TimeInterval) {
        looked = now
        count(received, now: now)
        // Without arriving audio the level is only what the decoder made up.
        // And without decoding (a call stops it) nothing is known of the microphone.
        guard let level, isArriving(now: now) else {
            silentSince = nil
            return
        }
        if level > Self.microphoneFloor {
            lastLiveSound = now
            silentSince = nil
        } else if silentSince == nil {
            silentSince = now
        }
    }

    /// The same where a parent may talk to the room. What it sounds like says nothing
    /// then: with the iPad's word that its microphone works, it is as if that time
    /// hadn't passed. Without it, it counts as one that gives nothing.
    public mutating func record(received: [String: UInt64], level: Double?, cover: TalkCover, now: TimeInterval) {
        guard cover.isVouchedFor else {
            return record(received: received, level: cover.isCovered ? level.map { _ in 0 } : level, now: now)
        }
        let passed = now - looked
        looked = now
        count(received, now: now)
        guard isArriving(now: now) else { return silentSince = nil }
        lastLiveSound = lastLiveSound.map { $0 + passed }
        silentSince = silentSince.map { $0 + passed }
    }

    private mutating func count(_ received: [String: UInt64], now: TimeInterval) {
        for (stream, bytes) in received {
            if bytes > self.received[stream, default: 0] { lastArrival = now }
            self.received[stream] = bytes
        }
    }

    public func isArriving(now: TimeInterval) -> Bool {
        lastArrival.map { now - $0 <= Self.arrivalWindow } ?? false
    }

    public func isMicrophoneAlive(now: TimeInterval) -> Bool {
        lastLiveSound.map { now - $0 <= Self.microphoneWindow } ?? false
    }

    /// Only digital silence has arrived for long enough to call the microphone
    /// dead. Unlike `!isMicrophoneAlive`, not true of one that is unknown.
    public func isMicrophoneSilent(now: TimeInterval) -> Bool {
        guard isArriving(now: now), !isMicrophoneAlive(now: now), let silentSince else { return false }
        return now - silentSince >= Self.microphoneWindow
    }

    /// A new connection has to prove itself afresh.
    public mutating func reset() {
        self = SoundEvidence()
    }
}

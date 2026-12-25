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
    private var firstArrival: TimeInterval?
    private var lastArrival: TimeInterval?
    private var lastLiveSound: TimeInterval?

    public init() {}

    /// One look at the sound, at `now` (any monotonic clock, in seconds).
    /// - Parameters:
    ///   - received: bytes of encoded audio that have arrived so far, by stream
    ///     (any name that stays the same). Only a stream's own growth counts; a
    ///     smaller number means it started over and proves nothing yet.
    ///   - level: RMS of what was decoded since the last look, before any
    ///     volume or mute on this phone; nil if nothing was decoded.
    public mutating func record(received: [String: UInt64], level: Double?, now: TimeInterval) {
        for (stream, bytes) in received {
            if bytes > self.received[stream, default: 0] {
                lastArrival = now
                if firstArrival == nil { firstArrival = now }
            }
            self.received[stream] = bytes
        }
        // Without arriving audio the level is only what the decoder made up.
        if let level, level > Self.microphoneFloor, isArriving(now: now) { lastLiveSound = now }
    }

    public func isArriving(now: TimeInterval) -> Bool {
        lastArrival.map { now - $0 <= Self.arrivalWindow } ?? false
    }

    public func isMicrophoneAlive(now: TimeInterval) -> Bool {
        lastLiveSound.map { now - $0 <= Self.microphoneWindow } ?? false
    }

    /// Sound arrives, but it has been long enough to say that the microphone is
    /// dead. Unlike `isMicrophoneAlive`, not true of one that is still unknown.
    public func isMicrophoneSilent(now: TimeInterval) -> Bool {
        guard isArriving(now: now), !isMicrophoneAlive(now: now), let firstArrival else { return false }
        return now - firstArrival > Self.microphoneWindow
    }

    /// A new connection has to prove itself afresh.
    public mutating func reset() {
        self = SoundEvidence()
    }
}

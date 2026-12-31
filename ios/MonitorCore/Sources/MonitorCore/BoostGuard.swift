import Foundation

/// Picks the playout gain for the parent's listening boost so a loud sound
/// does not clip.
///
/// WebRTC applies a remote track's volume as a plain multiply that saturates,
/// so a crying baby at 10x would hard-clip. Feed this the peak of each decoded
/// buffer (before gain) and it returns the boost the parent chose, reduced
/// while a recent peak times that boost would pass `ceiling`. The peak is held
/// and decays over `release` seconds, so the gain comes back up smoothly once
/// the room is quiet again instead of pumping on every breath.
///
/// It reacts on the buffer after a peak arrives (about 10 ms), so the very
/// onset of a sudden loud sound can still clip briefly; everything after it
/// is held under the ceiling.
public struct BoostGuard: Equatable {
    /// About -1 dBFS.
    public static let fullCeiling = 0.9
    /// Highest output level allowed, linear full scale. Less while another room
    /// plays through another audio engine (`RoomBoosts.ceiling`).
    public var ceiling: Double
    /// Seconds for a held peak to fall to about a third (e^-1).
    public let release: Double
    public private(set) var heldPeak: Double = 0

    public init(ceiling: Double = BoostGuard.fullCeiling, release: Double = 2) {
        self.ceiling = ceiling
        self.release = release
    }

    /// Records a buffer's peak (absolute, linear, before gain) that arrived
    /// `elapsed` seconds after the previous one, and returns the gain to play
    /// at: `boost`, lowered as needed, never below 1 (never quieter than sent).
    public mutating func gain(boost: Double, bufferPeak: Double, elapsed: Double) -> Double {
        let decay = elapsed > 0 && release > 0 ? exp(-elapsed / release) : 1
        let peak = bufferPeak.isFinite ? abs(bufferPeak) : 0
        heldPeak = max(peak, heldPeak * decay)
        return Self.limit(boost: boost, peak: heldPeak, ceiling: ceiling)
    }

    /// The gain for `boost` given the current held peak, without new audio
    /// (when the parent changes the boost).
    public func gain(boost: Double) -> Double {
        Self.limit(boost: boost, peak: heldPeak, ceiling: ceiling)
    }

    public mutating func reset() {
        heldPeak = 0
    }

    /// Whether moving from `current` to `next` is worth a call into WebRTC
    /// (each one blocks on its signaling thread): always for a reduction, so
    /// clipping is caught at once, for an increase of at least 0.5 dB, and for
    /// the last step back up to `boost` (the level the parent chose), however
    /// small, so recovery never settles just below it.
    public static func shouldApply(current: Double, next: Double, boost: Double = .infinity) -> Bool {
        if next == current { return false }
        if next < current { return true }
        if next >= max(1, boost) { return true }
        guard current > 0 else { return next > 0 }
        return 20 * log10(next / current) >= 0.5
    }

    private static func limit(boost: Double, peak: Double, ceiling: Double) -> Double {
        let wanted = max(1, boost.isFinite ? boost : 1)
        guard peak > 0 else { return wanted }
        return max(1, min(wanted, ceiling / peak))
    }
}

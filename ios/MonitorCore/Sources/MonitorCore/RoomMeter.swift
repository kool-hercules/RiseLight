import Foundation

/// What is taken down of a room's sound as it is decoded, before any volume or
/// mute, and the gain to play it at. The gain only ever comes out of here:
/// nothing that is measured depends on it, so no check does.
public struct RoomMeter {
    private var guardrail = BoostGuard()
    private var boost: Double = 1
    /// The gain to play at now.
    public private(set) var gain: Double = 1
    private var lastBuffer: TimeInterval?
    /// The latest peak, falling off, for the level on the page.
    private var shown: Double = 0
    /// Sum of squares and count of the samples since `takeLevel`.
    private var energy: Double = 0
    private var samples = 0
    /// Nil while nobody asks whether the room is loud.
    private var moments: SoundMoments?

    public init() {}

    /// One decoded buffer: its loudest sample, sum of squares and number of samples.
    /// `listen` hands it on to what looks for a loud room. True if the gain changed.
    public mutating func hear(peak: Double, energy: Double, samples: Int, now: TimeInterval, listen: (inout SoundMoments) -> Void) -> Bool {
        let elapsed = lastBuffer.map { now - $0 } ?? 0
        lastBuffer = now
        shown = max(peak, shown * exp(-elapsed / 0.1))
        self.energy += energy
        self.samples += samples
        if moments != nil { listen(&moments!) }
        let next = guardrail.gain(boost: boost, bufferPeak: peak, elapsed: elapsed)
        guard BoostGuard.shouldApply(current: gain, next: next, boost: boost) else { return false }
        gain = next
        return true
    }

    /// The parent's volume, 1 to 10, and how loud this room may get (`BoostGuard.ceiling`).
    /// False if that is what it was already.
    public mutating func setBoost(_ value: Double, ceiling: Double) -> Bool {
        let next = min(10, max(1, value.isFinite ? value : 1))
        guard next != boost || ceiling != guardrail.ceiling else { return false }
        boost = next
        guardrail.ceiling = ceiling
        gain = guardrail.gain(boost: boost)
        return true
    }

    /// RMS of the audio decoded since the last call (1 is full scale), nil if
    /// there was none.
    public mutating func takeLevel() -> Double? {
        guard samples > 0 else { return nil }
        defer { (energy, samples) = (0, 0) }
        return (energy / Double(samples)).squareRoot()
    }

    /// The loudest just now (1 is full scale), nil if nothing was decoded for a moment.
    public func currentPeak(now: TimeInterval) -> Double? {
        guard let lastBuffer, now - lastBuffer < 0.3 else { return nil }
        return shown
    }

    /// Whether to listen for a loud room. Off, it costs nothing.
    public mutating func setListensForLoud(_ listens: Bool) {
        if listens != (moments != nil) { moments = listens ? SoundMoments() : nil }
    }

    /// What was heard since the last call.
    public mutating func takeMoments() -> [SoundMoment] { moments?.take() ?? [] }

    /// A new session: forget the last one's peaks and timing. The volume stays.
    public mutating func reset() {
        (energy, samples, shown, lastBuffer) = (0, 0, 0, nil)
        guardrail.reset()
        gain = boost
    }
}

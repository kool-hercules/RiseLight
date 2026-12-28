import Foundation

/// Since when a room's sound has been gone, for the ring. Counts from the last
/// real sound, and only sound that lasts starts the count again: a second of it
/// now and then, or a dead microphone that seems alive for a moment after a
/// reconnect, would otherwise keep a lost room silent all night.
/// The page counts the same way (utils/soundEvidence.ts).
public struct SoundLoss: Equatable {
    /// How long the sound has to be gone before the ring.
    public static let ringAfter: TimeInterval = 120
    /// How long sound has to last to end a loss.
    public static let steady: TimeInterval = 10
    /// How long sound may pause and still be the same stretch of it.
    static let pause: TimeInterval = 3

    /// The last sound of the last steady stretch, or when sound began to be expected.
    private var from: TimeInterval?
    private var looked: TimeInterval = 0
    /// How much of the time since `from` had no sound.
    private var gone: TimeInterval = 0
    private var stretchFrom: TimeInterval = 0
    private var lastSound: TimeInterval?
    /// The first sound of all ends the wait for it, however short it is.
    private var endsLoss = false

    public init() {}

    /// Nothing is missing at `now`: sound isn't expected yet.
    public mutating func begin(now: TimeInterval) {
        self = SoundLoss()
        from = now
        looked = now
    }

    /// Something else has the audio (a call, Siri), so nothing can be known:
    /// the time until `now` doesn't count, and what was known before stays.
    public mutating func hold(now: TimeInterval) {
        guard let from else { return begin(now: now) }
        let passed = now - looked
        self.from = from + passed
        looked = now
        stretchFrom += passed
        lastSound = lastSound.map { $0 + passed }
    }

    /// Once a second or so. `sound`: when real sound was last heard, on the same clock.
    public mutating func look(sound: TimeInterval?, now: TimeInterval) {
        guard let from else { return begin(now: now) }
        let passed = now - looked
        looked = now
        let paused = lastSound.map { now - $0 > Self.pause } ?? true
        guard let sound, sound > lastSound ?? from else {
            if paused { gone += passed }
            return
        }
        if paused {
            stretchFrom = sound
            endsLoss = lastSound == nil
        }
        if endsLoss || sound - stretchFrom >= Self.steady {
            self.from = sound
            gone = 0
        }
        lastSound = sound
    }

    /// Not when there was sound for most of the time: then the loss is newer.
    public func isRingDue(now: TimeInterval) -> Bool {
        guard let from, now - from >= Self.ringAfter else { return false }
        return gone * 2 >= now - from - Self.pause
    }
}

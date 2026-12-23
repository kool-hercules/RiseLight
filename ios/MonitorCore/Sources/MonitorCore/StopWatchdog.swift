import Foundation

/// A dead man's switch for the parent's monitor. While monitoring runs, a
/// "monitor stopped" notification is kept scheduled `fireAfter` seconds out
/// and pushed back every `rearmEvery` seconds. If iOS kills or suspends the
/// app (memory pressure, a crash, a force quit), nothing pushes it back and
/// it fires, so the parent learns that the phone stopped listening instead of
/// finding out in the morning. Stopping on purpose cancels it.
public struct StopWatchdog: Equatable {
    public let fireAfter: TimeInterval
    public let rearmEvery: TimeInterval
    public private(set) var armedAt: TimeInterval?

    public init(fireAfter: TimeInterval = 90, rearmEvery: TimeInterval = 20) {
        precondition(rearmEvery < fireAfter, "the watchdog must be pushed back before it fires")
        self.fireAfter = fireAfter
        self.rearmEvery = rearmEvery
    }

    public var isArmed: Bool { armedAt != nil }

    /// Call on every tick while monitoring runs. True when the caller should
    /// (re)schedule the notification `fireAfter` seconds from now.
    public mutating func shouldRearm(now: TimeInterval) -> Bool {
        if let armedAt, now - armedAt < rearmEvery, now >= armedAt { return false }
        armedAt = now
        return true
    }

    /// Stopped, suspended or handed to another warning on purpose: the caller
    /// cancels the notification.
    public mutating func disarm() {
        armedAt = nil
    }
}

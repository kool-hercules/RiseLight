import Foundation

/// Exponential reconnect delays: 1s, 2s, 4s ... capped at `maximum` (30s).
public struct ReconnectBackoff {
    public let initial: TimeInterval
    public let maximum: TimeInterval
    public private(set) var attempt = 0

    public init(initial: TimeInterval = 1, maximum: TimeInterval = 30) {
        self.initial = initial
        self.maximum = maximum
    }

    /// The delay before the next attempt; each call backs off further.
    public mutating func nextDelay() -> TimeInterval {
        let delay = min(maximum, initial * pow(2, Double(min(attempt, 16))))
        attempt += 1
        return delay
    }

    public mutating func reset() {
        attempt = 0
    }
}

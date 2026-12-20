import Foundation

/// Decides when the parent should be alarmed that the nursery went quiet for
/// the wrong reason: the nursery left the room, stopped sending audio, or our
/// own connection is down.
///
/// Feed it the current health whenever anything changes and on a regular tick.
/// It raises the alarm once health has been bad for `threshold` seconds without
/// a break, clears it as soon as health returns, and re-arms for the next drop.
public final class DropAlertTimer {
    public enum Event: Equatable {
        case alarmStarted
        case alarmCleared
    }

    public let threshold: TimeInterval
    public private(set) var isAlerting = false
    /// When the current unhealthy stretch began, if one is in progress.
    public private(set) var unhealthySince: TimeInterval?

    public init(threshold: TimeInterval = 30) {
        self.threshold = threshold
    }

    /// Reports the current health at `now` (any monotonic clock, in seconds).
    /// Returns an event only when the alarm turns on or off.
    @discardableResult
    public func update(healthy: Bool, now: TimeInterval) -> Event? {
        if healthy {
            unhealthySince = nil
            guard isAlerting else { return nil }
            isAlerting = false
            return .alarmCleared
        }
        let since = unhealthySince ?? now
        unhealthySince = since
        guard !isAlerting, now - since >= threshold else { return nil }
        isAlerting = true
        return .alarmStarted
    }

    /// Forgets any drop in progress (monitoring stopped). Silent: callers that
    /// were alerting stop their own alarm.
    public func reset() {
        isAlerting = false
        unhealthySince = nil
    }
}

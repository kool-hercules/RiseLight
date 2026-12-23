import Foundation

/// Decides when the parent should be alarmed that the nursery went quiet for
/// the wrong reason: the nursery left the room, stopped sending audio, or our
/// own connection is down.
///
/// Feed it the current health whenever anything changes and on a regular tick.
/// It arms once health has been good at least once (a nursery that was never
/// on is "waiting", not "dropped"), raises the alarm once health has then been
/// bad for `threshold` seconds without a break, clears it as soon as health
/// returns, and re-arms for the next drop. `arm()` skips the "good at least once"
/// condition.
public final class DropAlertTimer {
    public enum Event: Equatable {
        case alarmStarted
        case alarmCleared
    }

    public let threshold: TimeInterval
    public private(set) var isAlerting = false
    /// When the current unhealthy stretch began, if one is in progress.
    public private(set) var unhealthySince: TimeInterval?
    /// Whether health has been good since the last reset; nothing alarms before.
    public private(set) var isArmed = false

    public init(threshold: TimeInterval = 30) {
        self.threshold = threshold
    }

    /// Reports the current health at `now` (any monotonic clock, in seconds).
    /// Returns an event only when the alarm turns on or off.
    @discardableResult
    public func update(healthy: Bool, now: TimeInterval) -> Event? {
        if healthy {
            isArmed = true
            unhealthySince = nil
            guard isAlerting else { return nil }
            isAlerting = false
            return .alarmCleared
        }
        guard isArmed else { return nil }
        let since = unhealthySince ?? now
        unhealthySince = since
        guard !isAlerting, now - since >= threshold else { return nil }
        isAlerting = true
        return .alarmStarted
    }

    /// Arms without having been healthy yet: the parent expects sound from this
    /// room (they just switched to it, or heard it before a relaunch), so if it
    /// never sends any that must alarm like one that went quiet.
    public func arm() {
        isArmed = true
    }

    /// Forgets any drop in progress but stays armed if it was: playback paused
    /// or resumed. A nursery lost meanwhile gets the full threshold to come
    /// back, then alarms. Silent, like `reset`.
    public func restart() {
        isAlerting = false
        unhealthySince = nil
    }

    /// Forgets any drop in progress and disarms (monitoring stopped or
    /// moved to another room). Silent: callers that were alerting stop their own alarm.
    public func reset() {
        isArmed = false
        isAlerting = false
        unhealthySince = nil
    }
}

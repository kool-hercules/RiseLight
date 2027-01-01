import Foundation

/// Decides when the parent should be alarmed that the nursery went quiet for
/// the wrong reason: the nursery left the room, stopped sending audio, or our
/// own connection is down.
///
/// Feed it the current health whenever anything changes and on a regular tick.
/// It arms once health has been good at least once (a nursery that was never
/// on is "waiting", not "dropped") and raises the alarm once health has then been
/// bad for `threshold` seconds without a break, or for more than `allowance`
/// seconds in all of the last `window`: sound that is almost entirely lost must
/// not pass because a moment of it gets through now and then. It clears as soon
/// as health returns, or after `steady` seconds of it when sound was coming and
/// going, and re-arms for the next drop. `arm()` skips the "good at least once"
/// condition.
public final class DropAlertTimer {
    public enum Event: Equatable {
        case alarmStarted
        case alarmCleared
    }

    public let threshold: TimeInterval
    public let allowance: TimeInterval
    public let window: TimeInterval
    public let steady: TimeInterval
    public private(set) var isAlerting = false
    /// When the current unhealthy stretch began, if one is in progress.
    public private(set) var unhealthySince: TimeInterval?
    /// Whether health has been good since the last reset; nothing alarms before.
    public private(set) var isArmed = false
    /// Unhealthy stretches that ended within the last `window`.
    private var gaps: [(start: TimeInterval, end: TimeInterval)] = []
    private var healthySince: TimeInterval?
    /// The alarm is for sound that comes and goes, so a moment of it is no
    /// reason to stop.
    private var isBroken = false
    /// `gaps` includes one the parent was alarmed about.
    private var hadAlarm = false
    private var looked: TimeInterval?

    public init(threshold: TimeInterval = 30, allowance: TimeInterval = 45, window: TimeInterval = 90, steady: TimeInterval = 10) {
        self.threshold = threshold
        self.allowance = allowance
        self.window = window
        self.steady = steady
    }

    /// Reports the current health at `now` (any monotonic clock, in seconds).
    /// Returns an event only when the alarm turns on or off.
    @discardableResult
    public func update(healthy: Bool, now: TimeInterval) -> Event? {
        looked = now
        if healthy {
            isArmed = true
            if let start = unhealthySince { gaps.append((start, now)) }
            unhealthySince = nil
            let since = healthySince ?? now
            healthySince = since
            let isSteady = now - since >= steady
            guard isAlerting, !isBroken || isSteady else {
                // An outage the parent was alarmed about is over: hiccups that
                // follow start a count of their own.
                if isSteady, hadAlarm { forget() }
                return nil
            }
            isAlerting = false
            if isSteady { forget() }
            return .alarmCleared
        }
        healthySince = nil
        guard isArmed else { return nil }
        let since = unhealthySince ?? now
        unhealthySince = since
        guard !isAlerting else { return nil }
        let isDrop = now - since >= threshold
        guard isDrop || unheard(now: now) > allowance else { return nil }
        isAlerting = true
        hadAlarm = true
        isBroken = !isDrop
        return .alarmStarted
    }

    /// Nothing can be known (a parent talks to the room): as if the time since the
    /// last look hadn't passed.
    public func hold(now: TimeInterval) {
        let passed = now - (looked ?? now)
        looked = now
        unhealthySince = unhealthySince.map { $0 + passed }
        healthySince = healthySince.map { $0 + passed }
        gaps = gaps.map { ($0.start + passed, $0.end + passed) }
    }

    /// Seconds without health in the last `window`.
    private func unheard(now: TimeInterval) -> TimeInterval {
        let from = now - window
        gaps.removeAll { $0.end <= from }
        return gaps.reduce(now - max(from, unhealthySince ?? now)) { $0 + $1.end - max(from, $1.start) }
    }

    private func forget() {
        gaps = []
        hadAlarm = false
        isBroken = false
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
        healthySince = nil
        forget()
    }

    /// Forgets any drop in progress and disarms (monitoring stopped or
    /// moved to another room). Silent: callers that were alerting stop their own alarm.
    public func reset() {
        restart()
        isArmed = false
    }
}

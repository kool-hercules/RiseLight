import Foundation

/// Decides when a stopped playout engine (the AVAudioEngine that plays the
/// nursery) is worth rejoining the room for, which restarts it.
///
/// Rejoining is what fixes an engine that interruptions or route changes left
/// stopped, but it does not fix one that cannot run at all. Rejoining on a
/// fixed cadence then loops forever (each successful connect resets the
/// connection backoff), so restarts here back off on their own: 10s, 20s, 40s
/// ... capped at `maximumInterval`. The count only resets once the engine has
/// kept running for `stableAfter` seconds, so an engine that starts and dies
/// right away keeps backing off. The drop alarm (which also needs a running
/// engine) tells the parent meanwhile.
///
/// The same policy decides when to rejoin because a subscribed microphone
/// delivers nothing: after a long outage WebRTC can come back connected with a
/// stream that never starts again. "Running" then means that audio arrives.
public struct PlayoutRestartPolicy: Equatable {
    /// How long the engine must be stopped before a restart (it restarts
    /// itself after most route changes).
    public let grace: TimeInterval
    public let interval: TimeInterval
    public let maximumInterval: TimeInterval
    public let stableAfter: TimeInterval
    /// Restarts in a row that did not leave the engine running.
    public private(set) var restarts = 0
    private var stoppedSince: TimeInterval?
    private var runningSince: TimeInterval?
    private var nextRestartAt = -TimeInterval.infinity
    /// `allowRestartAfterRouteChange` may skip the backoff once, then not
    /// again until the engine has run steadily: otherwise headphones flapping
    /// on and off would rejoin every `grace` seconds, the loop the backoff
    /// exists to stop.
    private var routeSkipAvailable = true
    /// A skip asked for and not yet used. It covers only a stop that follows
    /// the change: seeing the engine run (or not expected to) drops it.
    private var skipRequested: SkipReason?
    private enum SkipReason { case interruption, routeChange }

    public init(grace: TimeInterval = 5, interval: TimeInterval = 10, maximumInterval: TimeInterval = 300, stableAfter: TimeInterval = 60) {
        self.grace = grace
        self.interval = interval
        self.maximumInterval = maximumInterval
        self.stableAfter = stableAfter
    }

    /// Reports the engine at `now` (any monotonic clock, in seconds).
    /// `expected` is false while the engine has no reason to run (not
    /// connected, nothing subscribed, a call holds the audio session). Returns
    /// true when the caller should rejoin now.
    public mutating func update(expected: Bool, running: Bool, now: TimeInterval) -> Bool {
        guard expected else {
            stoppedSince = nil
            runningSince = nil
            skipRequested = nil
            return false
        }
        if running {
            stoppedSince = nil
            skipRequested = nil
            let since = runningSince ?? now
            runningSince = since
            if now - since >= stableAfter {
                restarts = 0
                nextRestartAt = -.infinity
                routeSkipAvailable = true
            }
            return false
        }
        runningSince = nil
        let since = stoppedSince ?? now
        stoppedSince = since
        guard now - since >= grace, now >= nextRestartAt || skipRequested != nil else { return false }
        if now < nextRestartAt, skipRequested == .routeChange { routeSkipAvailable = false }
        skipRequested = nil
        nextRestartAt = now + min(maximumInterval, interval * pow(2, Double(min(restarts, 16))))
        restarts += 1
        stoppedSince = nil
        return true
    }

    /// An interruption (a call) ended, so the engine may run again: allow the
    /// next restart without waiting out the backoff, so the nursery is heard
    /// right after hanging up. The count is kept, so later restarts still back
    /// off.
    public mutating func allowRestartNow() {
        skipRequested = .interruption
    }

    /// Headphones came or went, which may have stopped the engine: like
    /// `allowRestartNow`, but only one restart per steady run may skip the
    /// wait this way.
    public mutating func allowRestartAfterRouteChange() {
        if routeSkipAvailable, skipRequested == nil { skipRequested = .routeChange }
    }

    /// Monitoring (re)started: forget everything.
    public mutating func reset() {
        self = PlayoutRestartPolicy(grace: grace, interval: interval, maximumInterval: maximumInterval, stableAfter: stableAfter)
    }
}

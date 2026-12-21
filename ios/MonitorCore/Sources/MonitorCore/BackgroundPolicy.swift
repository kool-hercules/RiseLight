import Foundation

/// Decides when the parent's native audio gives up the audio session because
/// the app went to the background, and when it takes it back.
///
/// "Background sound" on (the default) never suspends. Off, the audio plays
/// only while RiseLight is open: leaving the app suspends everything (room,
/// players, drop alarm, audio session) and returning resumes it. A stop or a
/// revocation is final and is never undone by a resume.
public struct BackgroundPolicy: Equatable {
    public enum Action: Equatable {
        case suspend
        case resume
    }

    /// The Background sound setting. Survives stops and restarts.
    public private(set) var backgroundSound = true
    public private(set) var isInBackground = false
    /// Monitoring is started and not stopped or refused (suspended counts).
    public private(set) var isRunning = false
    public private(set) var isSuspended = false

    public init() {}

    /// Monitoring (re)started. Starting in the background with Background
    /// sound off (Listen tapped just before locking, say) suspends right away:
    /// no further background transition will come to do it.
    public mutating func started(inBackground: Bool) -> Action? {
        isRunning = true
        isSuspended = false
        isInBackground = inBackground
        return suspendIfNeeded()
    }

    /// Stopped for good: an explicit stop, a revocation or a teardown.
    public mutating func stopped() {
        isRunning = false
        isSuspended = false
    }

    /// Turning it on while suspended changes nothing until the app is back in
    /// the foreground; turning it off while already in the background (and
    /// still playing) suspends right away.
    public mutating func setBackgroundSound(_ enabled: Bool) -> Action? {
        backgroundSound = enabled
        return suspendIfNeeded()
    }

    public mutating func didEnterBackground() -> Action? {
        isInBackground = true
        return suspendIfNeeded()
    }

    /// Call for both willEnterForeground and didBecomeActive; repeats are no-ops.
    public mutating func didReturnToForeground() -> Action? {
        isInBackground = false
        guard isRunning, isSuspended else { return nil }
        isSuspended = false
        return .resume
    }

    private mutating func suspendIfNeeded() -> Action? {
        guard isInBackground, isRunning, !isSuspended, !backgroundSound else { return nil }
        isSuspended = true
        return .suspend
    }
}

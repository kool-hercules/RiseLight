import Foundation

/// Whether something more important (a phone call, Siri) holds the audio, and
/// when to try taking it back.
///
/// iOS announces an interruption only to a session that was playing, and then
/// also says when it ends. A session that starts during a call hears neither:
/// activating it just fails. So that is found by trying, and ends the same way.
public struct InterruptionTracker: Equatable {
    /// Announced interruptions end by themselves; trying is only a backstop
    /// for apps that never say they are done.
    public static let announcedProbe: (after: TimeInterval, every: TimeInterval) = (300, 60)
    /// Nobody will say when this one ends, and the drop alarm waits for it.
    public static let foundProbe: TimeInterval = 5

    private enum Source { case announced, found }
    private var source: Source?
    private var since: TimeInterval = 0
    private var lastProbe: TimeInterval = 0

    public init() {}

    public var isInterrupted: Bool { source != nil }

    /// iOS said so. Returns whether this is news.
    @discardableResult
    public mutating func announced(now: TimeInterval) -> Bool {
        begin(.announced, now: now)
    }

    /// Activating the session failed because something else holds it. Also for
    /// an announced one that said it was over and wasn't. Returns whether this
    /// is news.
    @discardableResult
    public mutating func foundHeld(now: TimeInterval) -> Bool {
        begin(.found, now: now)
    }

    public mutating func ended() {
        source = nil
    }

    /// Call regularly; true when it is time to try activating the session.
    public mutating func shouldProbe(now: TimeInterval) -> Bool {
        switch source {
        case nil:
            return false
        case .found:
            guard now - lastProbe >= Self.foundProbe else { return false }
        case .announced:
            guard now - since > Self.announcedProbe.after, now - lastProbe > Self.announcedProbe.every else { return false }
        }
        lastProbe = now
        return true
    }

    private mutating func begin(_ next: Source, now: TimeInterval) -> Bool {
        let isNews = source == nil
        if isNews { since = now }
        source = next
        lastProbe = now
        return isNews
    }
}

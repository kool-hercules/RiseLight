import Foundation

/// A parent holds the page's talk button for one room. That room isn't heard on
/// this phone meanwhile, or the phone would send its sound back to it.
///
/// The page says when it starts and ends. If it no longer can (it was reloaded or
/// ended by iOS under the parent's finger), this ends by itself: a room must never
/// stay silent without anybody knowing.
public struct TalkTurn: Equatable {
    /// A little more than the page allows itself (TALK_LIMIT_MS).
    public static let limit: TimeInterval = 65

    public private(set) var nurseryId: String?
    private var since: TimeInterval = 0

    public init() {}

    public mutating func begin(_ nurseryId: String, now: TimeInterval) {
        self.nurseryId = nurseryId
        since = now
    }

    /// Returns whether anybody was talking.
    @discardableResult
    public mutating func end() -> Bool {
        defer { nurseryId = nil }
        return nurseryId != nil
    }

    public func isOverdue(now: TimeInterval) -> Bool { nurseryId != nil && now - since > Self.limit }
}

import Foundation

/// Whether what arrives now is the room's sound. While a parent talks to the
/// room, its iPad sends something else in place of its microphone: that proves the
/// connection, and says nothing about the room, good or bad. The page does the same
/// (utils/talk/talkCover.ts, composables/useRoomWatch.ts).
public struct TalkCover: Equatable {
    /// What the iPad sent instead may still be on its way, or wait to be played.
    static let after: TimeInterval = 1.5
    /// No talk lasts longer than this with its two ends. An iPad that still says
    /// so has lost count, and its room must not stay unchecked for that.
    static let longest: TimeInterval = 70

    public enum Finding: Equatable {
        /// Nobody talks: it is what it looks like.
        case open
        /// As it was before the talk, which doesn't count: nothing is lost or proven.
        case held
        /// It was lost before, or is now, and its clock goes on.
        case lost
    }

    /// Somebody talks, as far as the iPad can be believed.
    public private(set) var isTalkedTo = false
    public private(set) var isCovered = false
    private var from: TimeInterval?
    private var until = -TimeInterval.infinity
    /// At the last look that counted.
    private var wasHeard = false
    private var everHeard = false

    public init() {}

    /// `isBusy`: what the iPad says.
    public mutating func look(isBusy: Bool, now: TimeInterval) {
        guard isBusy else {
            if isTalkedTo { until = now + Self.after }
            from = nil
            isTalkedTo = false
            isCovered = now < until
            return
        }
        from = from ?? now
        isTalkedTo = now - from! < Self.longest
        if isTalkedTo { until = now + Self.after }
        isCovered = isTalkedTo
    }

    /// - Parameters:
    ///   - isHearing: the room would count as heard (`ListeningSnapshot`).
    ///   - isArriving: something arrives, from a microphone that isn't known to be dead.
    ///   - isLost: the parent has been told that it is.
    public mutating func judge(isHearing: Bool, isArriving: Bool, isLost: Bool) -> Finding {
        guard isCovered else {
            wasHeard = isHearing
            everHeard = everHeard || isHearing
            return .open
        }
        if !isLost, wasHeard ? isHearing : !everHeard && isArriving { return .held }
        wasHeard = false
        return .lost
    }
}

/// What the iPad says on a direct connection about talking: true while somebody
/// does. Nil: it is about something else (utils/talk/talkMessages.ts).
public func saysTalking(_ data: Data) -> Bool? {
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], object["type"] as? String == "talk-ready" else { return nil }
    return object["busy"] as? Bool ?? false
}

/// The same in LiveKit, in the attributes of the iPad.
public func saysTalking(_ attributes: [String: String]) -> Bool { attributes["talk"] == "busy" }

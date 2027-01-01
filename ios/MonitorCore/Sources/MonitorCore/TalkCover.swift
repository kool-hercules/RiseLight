import Foundation

/// Whether what arrives now is the room's sound. While a parent talks to the
/// room, its iPad sends something else in place of its microphone: that proves the
/// connection, and says nothing about the room, good or bad. Only the iPad can
/// tell whether its microphone works, and says so. The page does the same
/// (utils/talk/talkCover.ts, composables/useRoomWatch.ts).
public struct TalkCover: Equatable {
    /// What the iPad sent instead may still be on its way, or wait to be played.
    static let after: TimeInterval = 1.5
    /// No talk lasts longer than this with its two ends. An iPad that still says
    /// so has lost count: it may send anything, and nothing it says of its
    /// microphone counts.
    static let longest: TimeInterval = 70

    /// Somebody talks, as far as the iPad can be believed.
    public private(set) var isTalkedTo = false
    public private(set) var isCovered = false
    /// The iPad hears that its microphone works.
    private var isAlive = false
    private var from: TimeInterval?
    private var until = -TimeInterval.infinity

    public init() {}

    public mutating func look(_ says: NurseryTalk, now: TimeInterval) {
        guard says != .nobody else {
            if from != nil { until = now + Self.after }
            from = nil
            isTalkedTo = false
            isCovered = now < until
            return
        }
        let since = from ?? now
        from = since
        isTalkedTo = now - since < Self.longest
        isCovered = true
        isAlive = isTalkedTo && says == .alive
    }

    /// The room's sound would arrive, by the iPad's word: its clocks wait, and nothing
    /// is lost or proven. Otherwise they go on as ever, so that a dead microphone is
    /// told no later for the talk.
    public func holds(isArriving: Bool) -> Bool { isVouchedFor && isArriving }

    /// What arrives isn't the room's sound, but that would arrive too.
    public var isVouchedFor: Bool { isCovered && isAlive }
}

/// What a room's iPad says in LiveKit, which keeps an attribute for as long as it believes
/// in the iPad. That its microphone works is repeated every 5 seconds, with another
/// `talkBeat` each time. One that is too old no longer vouches for it
/// (createTalkBeat in utils/talk/talkCover.ts).
public struct TalkBeat {
    static let lasts: TimeInterval = 15
    private var last: (beat: String?, at: TimeInterval)?

    public init() {}

    public mutating func look(_ attributes: [String: String], now: TimeInterval) -> NurseryTalk {
        let says = NurseryTalk(attributes)
        guard says == .alive else {
            last = nil
            return says
        }
        let beat = attributes["talkBeat"]
        let since = last.flatMap { $0.beat == beat ? $0.at : nil } ?? now
        last = (beat, since)
        return now - since < Self.lasts ? .alive : .unknown
    }
}

/// What a room's iPad says of somebody talking to it (utils/talk/talkMessages.ts).
public enum NurseryTalk: Equatable {
    case nobody
    /// Somebody does, and the iPad's microphone is dead, or it can't tell.
    case unknown
    /// Somebody does, and the iPad hears that its microphone works.
    case alive

    /// On a direct connection. Nil: the message is about something else.
    public init?(_ data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        switch object["type"] as? String {
        case "talk-ready": self = object["busy"] as? Bool != true ? .nobody : object["alive"] as? Bool == true ? .alive : .unknown
        case "talk-off": self = .nobody
        default: return nil
        }
    }

    /// In LiveKit, in the attributes of the iPad.
    public init(_ attributes: [String: String]) {
        switch attributes["talk"] {
        case "busy-alive": self = .alive
        case "busy": self = .unknown
        default: self = .nobody
        }
    }

    /// On a direct connection it is said every second. An iPad that falls silent
    /// may go on sending something else, and no longer vouches for its microphone.
    public static let lasts: TimeInterval = 5
    public func said(_ ago: TimeInterval) -> NurseryTalk { self == .alive && ago >= Self.lasts ? .unknown : self }
}

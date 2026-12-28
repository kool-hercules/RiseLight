import Foundation

/// When to open the line to the connection service again. Each try asks our
/// server for a ticket, which counts towards the site's monthly calls. The waits
/// of utils/connection/socket.ts.
public struct LineBackoff: Equatable {
    static let first: TimeInterval = 1
    static let longest: TimeInterval = 15 * 60
    static let replacedFirst: TimeInterval = 60
    static let whileOff: TimeInterval = 60 * 60
    /// Open this long, a line counts as good, and the next failure starts from the shortest wait.
    public static let goodAfter: TimeInterval = 30

    public enum End: Equatable {
        case failed
        /// The service closed it, with this code (CLOSE in utils/connectionProtocol.ts).
        case closed(Int)
        case off
    }

    private var failures = 0
    private var replaced = 0

    public init() {}

    /// `mayHurry`: whether a hint that the network is back may cut the wait short.
    public mutating func wait(after end: End) -> (seconds: TimeInterval, mayHurry: Bool) {
        switch end {
        // Due for a new ticket, or someone's access changed.
        case .closed(4002), .closed(4003): return (Self.first / 4, true)
        // This phone connected a second time. Taking it back at once would go on for ever.
        case .closed(4001):
            defer { replaced += 1 }
            return (min(Self.longest, Self.replacedFirst * pow(2, Double(min(replaced, 16)))), false)
        case .off: return (Self.whileOff, false)
        case .failed, .closed:
            defer { failures += 1 }
            return (min(Self.longest, Self.first * pow(2, Double(min(failures, 16)))), true)
        }
    }

    public mutating func wasGood() { failures = 0 }
}

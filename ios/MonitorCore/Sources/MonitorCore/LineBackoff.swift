import Foundation

/// When to open the line to the connection service again. Each try asks our
/// server for a ticket, which counts towards the site's monthly calls. The waits
/// of utils/connection/socket.ts.
public struct LineBackoff: Equatable {
    static let first: TimeInterval = 1
    static let longest: TimeInterval = 15 * 60
    /// Without LiveKit nothing can be heard without this line. That mostly costs nothing, as the
    /// home's internet is what fails. When it is the service, that is asked first (`asksServiceFirst`).
    static let longestAtHome: TimeInterval = 60
    /// But our server no more often than this if it answers with an error, or the service
    /// answers and still lets nobody in, or not for long.
    static let ticketAtHome: TimeInterval = 5 * 60
    /// So many tickets in a row that brought no good line: perhaps the service is down.
    static let doubtfulAfter = 3
    static let replacedFirst: TimeInterval = 60
    static let whileOff: TimeInterval = 60 * 60
    /// Open this long, a line counts as good, and the next failure starts from the shortest wait.
    public static let goodAfter: TimeInterval = 30

    public enum End: Equatable {
        case failed
        /// Our server answered, with an error.
        case noTicket
        /// The service closed it, with this code (CLOSE in utils/connectionProtocol.ts).
        case closed(Int)
        case off
    }

    private var failures = 0
    private var replaced = 0
    private var wasted = 0
    private var askedAt = -TimeInterval.infinity
    private var wasDown = false

    public init() {}

    /// `mayHurry`: whether a hint that the network is back may cut the wait short.
    /// `homeOnly`: this family has no LiveKit.
    public mutating func wait(after end: End, homeOnly: Bool = false) -> (seconds: TimeInterval, mayHurry: Bool) {
        switch end {
        // Due for a new ticket, or someone's access changed.
        case .closed(4002), .closed(4003): return (Self.first / 4, true)
        // This phone connected a second time. Taking it back at once would go on for ever.
        case .closed(4001):
            defer { replaced += 1 }
            return (min(Self.longest, Self.replacedFirst * pow(2, Double(min(replaced, 16)))), false)
        case .off: return (Self.whileOff, false)
        case .failed, .noTicket, .closed:
            defer { failures += 1 }
            let longest = !homeOnly ? Self.longest : end == .noTicket ? Self.ticketAtHome : Self.longestAtHome
            return (min(longest, Self.first * pow(2, Double(min(failures, 16)))), true)
        }
    }

    public mutating func wasGood() {
        failures = 0
        wasted = 0
    }

    // MARK: - Without LiveKit: is a new ticket worth it?

    public mutating func askedForTicket(now: TimeInterval) { askedAt = now }
    public mutating func gotTicket() { wasted += 1 }
    /// What the network ended says nothing about the service.
    public mutating func networkChanged() { wasted = 0 }
    public var asksServiceFirst: Bool { wasted >= Self.doubtfulAfter }

    public mutating func service(answers: Bool, now: TimeInterval) -> Bool {
        defer { wasDown = !answers }
        let waited = now - askedAt
        // In the end also if it can't be reached this way: something may keep only this question from it.
        guard answers else { return waited >= Self.longest }
        return wasDown || waited >= min(Self.ticketAtHome, Self.first * pow(2, Double(min(wasted, 16))))
    }
}

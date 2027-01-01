import Foundation

/// Exponential reconnect delays: 1s, 2s, 4s ... capped at `maximum` (30s).
///
/// Without reception the waits stay short, because iOS doesn't always say when it is
/// back: a phone can show a network that carries nothing. The sound must then not wait
/// for a long delay to run out. A server that hangs looks the same unless something
/// else shows that the network works (`networkWorks`); then its waits grow as well.
/// Where nothing does, it gets a request about every 20 seconds for each room.
public struct ReconnectBackoff {
    /// The longest wait without reception. A try that gets no answer takes up to 15
    /// seconds itself.
    static let unreachedMaximum: TimeInterval = 5
    /// The longest wait for a server that gives no answer although the network works.
    static let unansweredMaximum: TimeInterval = 10
    /// What is left of `attempt` once reception was the trouble. Not zero: with
    /// reception that comes and goes, tries that do get through stay apart.
    static let keptAttempts = 2
    /// Without an answer, some of each wait is left out at random, so that not every
    /// phone asks a struggling server at the same moment.
    static let spread: ClosedRange<Double> = 0.8 ... 1

    public let initial: TimeInterval
    public let maximum: TimeInterval
    /// Tries in a row that failed although the network works.
    public private(set) var attempt = 0
    private var unreached = 0

    public init(initial: TimeInterval = 1, maximum: TimeInterval = 30) {
        self.initial = initial
        self.maximum = maximum
    }

    /// The delay before the next attempt; each call backs off further.
    /// `reached`: our server answered. `networkWorks`: something else did, during this try.
    public mutating func nextDelay(reached: Bool = true, networkWorks: Bool = false) -> TimeInterval {
        let spread = reached ? 1 : Double.random(in: Self.spread)
        guard reached || networkWorks else {
            attempt = min(attempt, Self.keptAttempts)
            defer { unreached += 1 }
            return min(maximum, Self.unreachedMaximum, delay(after: unreached)) * spread
        }
        unreached = 0
        defer { attempt += 1 }
        return min(maximum, reached ? maximum : Self.unansweredMaximum, delay(after: attempt)) * spread
    }

    private func delay(after attempts: Int) -> TimeInterval { initial * pow(2, Double(min(attempts, 16))) }

    public mutating func reset() {
        attempt = 0
        unreached = 0
    }
}

import Foundation

/// Exponential reconnect delays: 1s, 2s, 4s ... capped at `maximum` (30s).
///
/// Without reception the waits stay short: nobody is there to be bothered, and iOS
/// doesn't always say when it is back, because a phone can show a network that
/// carries nothing. The sound must then not wait for a long delay to run out.
public struct ReconnectBackoff {
    /// The longest wait while nothing can be reached. A try that gets no answer takes
    /// up to 15 seconds itself, so that is three or four small requests a minute. One
    /// that fails faster never left the phone.
    static let unreachedMaximum: TimeInterval = 5
    /// What is left of `attempt` once reception was the trouble. Not zero: with
    /// reception that comes and goes, tries that do get through stay apart.
    static let keptAttempts = 2

    public let initial: TimeInterval
    public let maximum: TimeInterval
    /// Tries in a row that got through and failed all the same.
    public private(set) var attempt = 0
    private var unreached = 0

    public init(initial: TimeInterval = 1, maximum: TimeInterval = 30) {
        self.initial = initial
        self.maximum = maximum
    }

    /// The delay before the next attempt; each call backs off further.
    /// `reached`: our server answered, so it isn't the reception.
    public mutating func nextDelay(reached: Bool = true) -> TimeInterval {
        guard reached else {
            attempt = min(attempt, Self.keptAttempts)
            defer { unreached += 1 }
            return min(maximum, Self.unreachedMaximum, delay(after: unreached))
        }
        unreached = 0
        defer { attempt += 1 }
        return min(maximum, delay(after: attempt))
    }

    private func delay(after attempts: Int) -> TimeInterval { initial * pow(2, Double(min(attempts, 16))) }

    public mutating func reset() {
        attempt = 0
        unreached = 0
    }
}

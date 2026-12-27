import Foundation

/// Did sound really arrive on one path? By what a receiver has counted so far,
/// never by what a connection says about itself. Like utils/direct/soundPath.ts.
public struct SoundArrival: Equatable {
    public struct Totals: Equatable {
        public let packets: UInt64
        /// Samples decoded from what arrived; nil if that doesn't count now (a
        /// call stops all decoding). A receiver keeps making some up for a dead
        /// stream, and those prove nothing.
        public let samples: UInt64?

        public init(packets: UInt64, samples: UInt64?) {
            self.packets = packets
            self.samples = samples
        }
    }

    /// No new sound for this long means that the path has stopped.
    public let stale: TimeInterval
    public private(set) var last: TimeInterval?
    private var before: Totals?
    private var since: TimeInterval = 0

    public init(stale: TimeInterval) { self.stale = stale }

    /// Nil: no answer in time, which says nothing about the sound.
    public mutating func record(_ totals: Totals?, now: TimeInterval) {
        guard let totals else { return }
        let previous = before
        before = totals
        guard let previous, totals.packets > previous.packets else { return }
        if let samples = totals.samples, samples <= previous.samples ?? 0 { return }
        if !isFresh(now: now) { since = now }
        last = now
    }

    public func isFresh(now: TimeInterval) -> Bool { last.map { now - $0 <= stale } ?? false }

    /// How long it has arrived without a break.
    public func steady(now: TimeInterval) -> TimeInterval { isFresh(now: now) ? now - since : 0 }
}

/// How far direct is trusted: longer waits each time it lets us down.
public struct DirectTrust: Equatable {
    static let firstHold: TimeInterval = 5
    static let longestHold: TimeInterval = 5 * 60
    /// After this long on direct without trouble, its record is clean again.
    static let forgive: TimeInterval = 10 * 60

    /// How long direct must be steady before moving to it. None until it has failed once.
    public private(set) var hold: TimeInterval = 0
    private var playingSince: TimeInterval?

    public init() {}

    mutating func started(now: TimeInterval) { playingSince = now }
    mutating func settle(now: TimeInterval) {
        if let playingSince, now - playingSince >= Self.forgive { hold = 0 }
    }

    mutating func failed() {
        playingSince = nil
        hold = min(Self.longestHold, hold == 0 ? Self.firstHold : hold * 3)
    }
}

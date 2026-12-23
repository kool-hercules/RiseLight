import Foundation

// The same rules as core/soundRule.mjs. Times are seconds.

struct PathEvidence {
    static let stale: TimeInterval = 0.4
    private var previous: (packets: Double, real: Double)?
    private(set) var lastArrival: TimeInterval?
    private var runSince: TimeInterval = 0

    mutating func sample(_ now: TimeInterval, packets: Double, real: Double) {
        defer { previous = (packets, real) }
        guard let previous, packets > previous.packets, real > previous.real else { return }
        if lastArrival.map({ now - $0 > Self.stale }) ?? true { runSince = now }
        lastArrival = now
    }

    /// For a source that reports less often than it is asked.
    mutating func stretched(to now: TimeInterval) { lastArrival = now }

    func fresh(_ now: TimeInterval) -> Bool { lastArrival.map { now - $0 <= Self.stale } ?? false }
    func steadyFor(_ now: TimeInterval) -> TimeInterval { fresh(now) ? now - runSince : 0 }
}

struct MicTruth {
    private var lastBeat: TimeInterval?
    private var lastAlive: TimeInterval = 0

    mutating func beat(_ now: TimeInterval, level: Double, live: Bool) {
        if lastBeat == nil || (live && level > -100) { lastAlive = now }
        lastBeat = now
    }

    func ok(_ now: TimeInterval) -> Bool { lastBeat.map { now - $0 <= 10 && now - lastAlive <= 10 } ?? true }
}

enum Path: String { case direct, livekit }

struct PathChooser {
    var hold: TimeInterval = 5
    var maxHold: TimeInterval = 300
    private(set) var active: Path?

    /// Returns the path being left, if this changed anything.
    mutating func update(_ now: TimeInterval, direct: PathEvidence, livekit: PathEvidence) -> Bool {
        let next: Path?
        switch active {
        case .direct: next = !direct.fresh(now) && livekit.fresh(now) ? .livekit : .direct
        case .livekit: next = (!livekit.fresh(now) && direct.fresh(now)) || direct.steadyFor(now) >= hold ? .direct : .livekit
        case nil: next = direct.fresh(now) ? .direct : livekit.fresh(now) ? .livekit : nil
        }
        guard next != active else { return false }
        if active == .direct { hold = min(maxHold, hold * 3) }
        active = next
        return true
    }
}

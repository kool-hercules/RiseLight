import Foundation

/// Whether a room is loud: crying that lasts about 10 seconds, or any other
/// noise that goes on for at least 30. Knows nothing about phones or where the sound was
/// measured.
///
/// Loud is measured against the room's own last few seconds, so a steady fan or
/// white noise becomes the background, also just after it was switched on. A
/// bang, a bark or a cough is over too soon to count.
public struct LoudRule: Equatable {
    /// Below this nothing is loud, however quiet the room was, in dB.
    static let minimum = -50.0
    /// How far above the background crying has to be, and any other noise.
    static let cryMargin = 8.0
    static let noiseMargin = 10.0
    /// The background is what the quietest fifth of this many moments stays under.
    static let background = 60
    /// This many of a second's ten moments make it a loud second.
    static let share = 3
    /// So many seconds of crying within so many.
    static let cry = (seconds: 6, of: 20)
    static let noise = (seconds: 30, of: 45)
    /// Seconds to get to know the room first.
    static let warmUp = 10

    public private(set) var isLoud = false
    private var waiting: [SoundMoment] = []
    private var levels: [Double] = []
    private var known = 0
    private var crying: [Bool] = []
    private var noisy: [Bool] = []

    public init() {}

    /// What was heard since the last call, however much that is.
    public mutating func hear(_ moments: [SoundMoment]) {
        waiting += moments
        while waiting.count >= 10 {
            second(Array(waiting.prefix(10)))
            waiting.removeFirst(10)
        }
    }

    private mutating func second(_ moments: [SoundMoment]) {
        levels = (levels + moments.map(\.level)).suffix(Self.background)
        known += 1
        let sorted = levels.sorted()
        let place = Double(sorted.count - 1) * 0.2
        let below = sorted[Int(place)]
        let floor = below + (sorted[min(Int(place) + 1, sorted.count - 1)] - below) * (place - place.rounded(.down))
        let isKnown = known > Self.warmUp
        let cries = moments.filter { $0.isCryLike && $0.level > max(floor + Self.cryMargin, Self.minimum) }
        let noises = moments.filter { $0.level > max(floor + Self.noiseMargin, Self.minimum) }
        crying = (crying + [isKnown && cries.count >= Self.share]).suffix(Self.cry.of)
        noisy = (noisy + [isKnown && noises.count >= Self.share]).suffix(Self.noise.of)
        isLoud = crying.filter { $0 }.count >= Self.cry.seconds || noisy.filter { $0 }.count >= Self.noise.seconds
    }
}

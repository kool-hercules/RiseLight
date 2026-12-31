import Foundation

/// Whether a room is loud: crying that lasts about 10 seconds, or any other
/// noise that goes on for at least 30. Knows nothing about phones or where the sound was
/// measured.
///
/// Loud is measured against the room itself, in two ways. Sound that comes and goes
/// stands out from its own pauses in the last few seconds. Sound without pauses, such as a fan,
/// has to be clearly louder than the room usually is. After about a minute it is what
/// the room usually is, and is remembered for two hours: switching it on is loud
/// once, and a heater that comes and goes isn't loud every time. A bang, a bark or
/// a cough is over too soon to count.
///
/// Whatever steady sound is there when listening starts counts as usual: nothing
/// is known to compare it with. Crying and noise with pauses are loud from the start.
public struct LoudRule: Equatable {
    public enum Sound: Equatable {
        case crying, noise
    }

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
    /// The steady level is what nearly every second of the last minute reached even at its quietest.
    /// Crying has a breath in it every few seconds, and so never becomes steady.
    static let steady = 60
    /// How many minutes a steady level counts as usual.
    static let usual = 120

    public private(set) var sound: Sound?
    public var isLoud: Bool { sound != nil }
    private var waiting: [SoundMoment] = []
    private var levels: [Double] = []
    /// The quietest moment of each second.
    private var lows: [Double] = []
    /// The highest steady level of each minute.
    private var minutes: [Double] = []
    private var secondsInMinute = 0
    private var known = 0
    private var crying: [Bool] = []
    private var noisy: [Bool] = []

    public init() {}

    /// The room wasn't heard for a while. What it usually sounds like still holds, the rest doesn't.
    public mutating func forgetRecent() {
        let kept = minutes
        self = LoudRule()
        minutes = kept
    }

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
        lows = (lows + [moments.map(\.level).min() ?? 0]).suffix(Self.steady)
        known += 1
        let floor = Self.level(of: levels, above: 0.2)
        let steady = Self.level(of: lows, above: 0.1)
        // Only a whole minute is worth remembering.
        if lows.count == Self.steady { remember(steady) }
        let usual = minutes.max() ?? steady
        let isKnown = known > Self.warmUp
        let cries = moments.filter { $0.isCryLike && $0.level > max(min(floor, steady) + Self.cryMargin, Self.minimum) }
        let noises = moments.filter { $0.level > max(min(floor, usual) + Self.noiseMargin, Self.minimum) }
        crying = (crying + [isKnown && cries.count >= Self.share]).suffix(Self.cry.of)
        noisy = (noisy + [isKnown && noises.count >= Self.share]).suffix(Self.noise.of)
        sound = crying.filter { $0 }.count >= Self.cry.seconds ? .crying : noisy.filter { $0 }.count >= Self.noise.seconds ? .noise : nil
    }

    private mutating func remember(_ steady: Double) {
        if minutes.isEmpty || secondsInMinute == 60 {
            minutes = (minutes + [steady]).suffix(Self.usual)
            secondsInMinute = 0
        } else {
            minutes[minutes.count - 1] = max(minutes[minutes.count - 1], steady)
        }
        secondsInMinute += 1
    }

    /// What `share` of the levels stay under.
    private static func level(of levels: [Double], above share: Double) -> Double {
        let sorted = levels.sorted()
        let place = Double(sorted.count - 1) * share
        let below = sorted[Int(place)]
        return below + (sorted[min(Int(place) + 1, sorted.count - 1)] - below) * (place - place.rounded(.down))
    }
}

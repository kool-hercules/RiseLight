import Foundation

/// A tenth of a second of a room's sound, as `LoudRule` sees it.
public struct SoundMoment: Equatable {
    /// How loud it is without its low rumble, in dB (0 is full scale).
    public var level: Double
    /// It has the clear, high pitch of a cry. Laughter, a cat or a high voice can have it too.
    public var isCryLike: Bool

    public init(level: Double, isCryLike: Bool) {
        self.level = level
        self.isCryLike = isCryLike
    }
}

/// Says of a tenth of a second whether it sounds like crying. Another way of
/// telling (Apple's sound classifier, once it is known to work on a locked
/// iPhone) only has to provide this.
public protocol CryDetector {
    /// `samples`: mono, `rate` of them a second.
    mutating func isCryLike(_ samples: [Float], rate: Double) -> Bool
}

/// By pitch alone: a cry repeats itself clearly, 250 to 800 times a second.
/// Plain arithmetic, so it works wherever the app runs.
public struct PitchDetector: CryDetector {
    static let pitches = 250.0 ... 800.0
    /// How alike two repeats have to be (1 is exactly).
    static let clearness: Float = 0.6
    /// The pitches looked for. The lower ones tell a voice from a cry, whose multiples it shares.
    static let searched = 80.0 ... 1000.0

    public init() {}

    public func isCryLike(_ samples: [Float], rate: Double) -> Bool {
        let shortest = Int(rate / Self.searched.upperBound)
        let longest = Int(rate / Self.searched.lowerBound)
        guard shortest > 0, samples.count > 2 * longest else { return false }
        let likeness = samples.withUnsafeBufferPointer { samples in
            (0 ... longest).map { lag -> Float in
                guard lag == 0 || lag >= shortest else { return 0 }
                var sum: Float = 0
                for index in 0 ..< samples.count - lag { sum += samples[index] * samples[index + lag] }
                return sum / Float(samples.count - lag)
            }
        }
        guard likeness[0] > 0, let best = likeness[shortest...].max(), best >= Self.clearness * likeness[0] else { return false }
        // Every multiple of a repeat is one too: the shortest that is nearly as clear is the pitch.
        guard var lag = (shortest ... longest).first(where: { likeness[$0] >= 0.9 * best }) else { return false }
        while lag < longest, likeness[lag + 1] > likeness[lag] { lag += 1 }
        return Self.pitches.contains(rate / Double(lag))
    }
}

/// Turns decoded sound into moments, whatever size its buffers have.
public struct SoundMoments {
    /// Enough for a cry, and a sixth of the work.
    private static let wantedRate = 8000.0

    private var detector: CryDetector
    private var rate = 0.0
    private var step = 1
    private var sum: Float = 0
    private var summed = 0
    /// Without what is below 400 Hz (a fan, a lorry), for the level, and 200 Hz, for the pitch.
    private var forLevel = HighPass()
    private var forPitch = HighPass()
    private var energy = 0.0
    private var samples: [Float] = []
    private var finished: [SoundMoment] = []

    public init(detector: CryDetector = PitchDetector()) { self.detector = detector }

    /// One channel, `rate` samples a second.
    public mutating func hear(_ buffer: UnsafeBufferPointer<Float>, rate: Double) {
        hear(count: buffer.count, rate: rate) { buffer[$0] }
    }

    public mutating func hear(count: Int, rate: Double, sample: (Int) -> Float) {
        guard rate >= Self.wantedRate else { return }
        if rate != self.rate { tune(to: rate) }
        let inner = rate / Double(step)
        let wanted = Int(inner / 10)
        for index in 0 ..< count {
            let value = sample(index)
            sum += value.isFinite ? value : 0
            summed += 1
            guard summed == step else { continue }
            let mean = sum / Float(step)
            sum = 0
            summed = 0
            let high = Double(forLevel.pass(mean))
            energy += high * high
            samples.append(forPitch.pass(mean))
            guard samples.count >= wanted else { continue }
            let level = 10 * log10(max(energy / Double(samples.count), 1e-14))
            // A pitch in what is far too quiet to count is not worth looking for.
            let isCryLike = level > LoudRule.minimum && detector.isCryLike(samples, rate: inner)
            finished.append(SoundMoment(level: level, isCryLike: isCryLike))
            samples.removeAll(keepingCapacity: true)
            energy = 0
            // Nobody took them for a while: the app wasn't looking.
            if finished.count > 100 { finished.removeFirst(50) }
        }
    }

    public mutating func take() -> [SoundMoment] {
        defer { finished.removeAll(keepingCapacity: true) }
        return finished
    }

    private mutating func tune(to rate: Double) {
        self.rate = rate
        step = max(1, Int((rate / Self.wantedRate).rounded(.down)))
        let inner = rate / Double(step)
        forLevel = HighPass(from: 400, rate: inner)
        forPitch = HighPass(from: 200, rate: inner)
        (sum, summed, energy) = (0, 0, 0)
        samples.removeAll()
    }
}

/// Second-order Butterworth.
struct HighPass {
    private var b: (Float, Float, Float) = (1, 0, 0)
    private var a: (Float, Float) = (0, 0)
    private var state: (Float, Float) = (0, 0)

    init() {}

    init(from frequency: Double, rate: Double) {
        let w = 2 * Double.pi * frequency / rate
        let alpha = sin(w) / 2.0.squareRoot()
        let scale = 1 + alpha
        b = (Float((1 + cos(w)) / 2 / scale), Float(-(1 + cos(w)) / scale), Float((1 + cos(w)) / 2 / scale))
        a = (Float(-2 * cos(w) / scale), Float((1 - alpha) / scale))
    }

    mutating func pass(_ x: Float) -> Float {
        let y = b.0 * x + state.0
        state = (b.1 * x - a.0 * y + state.1, b.2 * x - a.1 * y)
        return y
    }
}

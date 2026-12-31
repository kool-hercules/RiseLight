import AVFoundation
import Foundation
import LiveKit
import MonitorCore

/// Measures each decoded buffer of the nursery's audio (WebRTC hands sinks the
/// audio before the track's volume is applied) and keeps the boost under
/// clipping with `BoostGuard`. Runs on LiveKit's renderer queue; `onChange`
/// asks the room to apply the new gain on the main actor. While the parent wants
/// to know of a loud room it also takes down what `LoudRule` needs.
final class BoostMeter: NSObject, AudioRenderer, @unchecked Sendable {
    var onChange: (@Sendable () -> Void)?
    private let lock = NSLock()
    private var guardrail = BoostGuard()
    private var boost: Double = 1
    private var applied: Double = 1
    private var lastBuffer: TimeInterval?
    /// The latest peak, falling off, for the level on the page.
    private var shown: Double = 0
    /// Sum of squares and count of the samples since `takeLevel`.
    private var energy: Double = 0
    private var samples = 0
    /// Nil while nobody asks whether the room is loud.
    private var moments: SoundMoments?
    private var test: AppleDetectorTest?
    /// An onChange is on its way to the main actor; later changes ride on it.
    private var changeQueued = false

    /// The gain to play at now. `consumingChange` is true only for the
    /// queued onChange's own apply, which lets the next change queue again.
    func takeGain(consumingChange: Bool) -> Double {
        lock.lock()
        defer { lock.unlock() }
        if consumingChange { changeQueued = false }
        return applied
    }

    /// RMS of the audio decoded since the last call (1 is full scale), nil if
    /// there was none.
    func takeLevel() -> Double? {
        lock.lock()
        defer { lock.unlock() }
        guard samples > 0 else { return nil }
        let level = (energy / Double(samples)).squareRoot()
        energy = 0
        samples = 0
        return level
    }

    /// The loudest just now (1 is full scale), nil if nothing was decoded for a moment.
    func currentPeak(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Double? {
        lock.lock()
        defer { lock.unlock() }
        guard let lastBuffer, now - lastBuffer < 0.3 else { return nil }
        return shown
    }

    /// Whether to listen for a loud room. Off, it costs nothing.
    func setListensForLoud(_ listens: Bool) {
        lock.lock()
        defer { lock.unlock() }
        if listens != (moments != nil) { moments = listens ? SoundMoments() : nil }
    }

    func setTest(_ test: AppleDetectorTest?) {
        lock.lock()
        self.test = test
        lock.unlock()
    }

    /// What was heard since the last call.
    func takeMoments() -> [SoundMoment] {
        lock.lock()
        defer { lock.unlock() }
        return moments?.take() ?? []
    }

    /// A new session: forget the last one's peaks and timing.
    func reset() {
        lock.lock()
        energy = 0
        samples = 0
        guardrail.reset()
        applied = boost
        lastBuffer = nil
        shown = 0
        changeQueued = false
        lock.unlock()
    }

    func setBoost(_ value: Double) {
        lock.lock()
        boost = min(10, max(1, value.isFinite ? value : 1))
        applied = guardrail.gain(boost: boost)
        lock.unlock()
    }

    func render(pcmBuffer: AVAudioPCMBuffer) {
        let (peak, bufferEnergy, bufferSamples) = Self.measure(pcmBuffer)
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        let elapsed = lastBuffer.map { now - $0 } ?? 0
        lastBuffer = now
        shown = max(peak, shown * exp(-elapsed / 0.1))
        energy += bufferEnergy
        samples += bufferSamples
        if moments != nil { Self.hear(pcmBuffer, &moments!) }
        let next = guardrail.gain(boost: boost, bufferPeak: peak, elapsed: elapsed)
        let changed = BoostGuard.shouldApply(current: applied, next: next, boost: boost)
        if changed { applied = next }
        let notify = changed && !changeQueued
        if notify { changeQueued = true }
        let test = test
        lock.unlock()
        test?.hear(pcmBuffer)
        if notify { onChange?() }
    }

    /// The first channel: a nursery sends one.
    private static func hear(_ buffer: AVAudioPCMBuffer, _ moments: inout SoundMoments) {
        let frames = Int(buffer.frameLength)
        let rate = buffer.format.sampleRate
        let step = buffer.stride
        if let data = buffer.floatChannelData?[0] {
            moments.hear(count: frames, rate: rate) { data[$0 * step] }
        } else if let data = buffer.int16ChannelData?[0] {
            moments.hear(count: frames, rate: rate) { Float(data[$0 * step]) / Float(Int16.max) }
        }
    }

    /// The loudest sample, the sum of squares and the number of samples.
    private static func measure(_ buffer: AVAudioPCMBuffer) -> (peak: Double, energy: Double, samples: Int) {
        let frames = Int(buffer.frameLength)
        let channels = Int(buffer.format.channelCount)
        var energy: Double = 0
        if let data = buffer.floatChannelData {
            var peak: Float = 0
            for channel in 0 ..< channels {
                for frame in 0 ..< frames {
                    let sample = data[channel][frame]
                    peak = max(peak, abs(sample))
                    energy += Double(sample * sample)
                }
            }
            return (Double(peak), energy, frames * channels)
        }
        if let data = buffer.int16ChannelData {
            let scale = Double(Int16.max)
            var peak: Int32 = 0
            for channel in 0 ..< channels {
                for frame in 0 ..< frames {
                    let sample = Int32(data[channel][frame])
                    peak = max(peak, abs(sample))
                    energy += Double(sample * sample)
                }
            }
            return (Double(peak) / scale, energy / (scale * scale), frames * channels)
        }
        return (0, 0, 0)
    }
}

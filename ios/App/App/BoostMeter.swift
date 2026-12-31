import AVFoundation
import Foundation
import LiveKit
import MonitorCore

/// Measures each decoded buffer of the nursery's audio (WebRTC hands sinks the
/// audio before the track's volume is applied) with `RoomMeter`, which also keeps
/// the boost under clipping. Runs on LiveKit's renderer queue; `onChange`
/// asks the room to apply the new gain on the main actor.
final class BoostMeter: NSObject, AudioRenderer, @unchecked Sendable {
    var onChange: (@Sendable () -> Void)?
    private let lock = NSLock()
    private var meter = RoomMeter()
    private var test: AppleDetectorTest?
    /// An onChange is on its way to the main actor; later changes ride on it.
    private var changeQueued = false

    private func locked<T>(_ work: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return work()
    }

    /// The gain to play at now. `consumingChange` is true only for the
    /// queued onChange's own apply, which lets the next change queue again.
    func takeGain(consumingChange: Bool) -> Double {
        locked {
            if consumingChange { changeQueued = false }
            return meter.gain
        }
    }

    func takeLevel() -> Double? { locked { meter.takeLevel() } }
    func currentPeak() -> Double? { locked { meter.currentPeak(now: ProcessInfo.processInfo.systemUptime) } }
    func setListensForLoud(_ listens: Bool) { locked { meter.setListensForLoud(listens) } }
    func setTest(_ test: AppleDetectorTest?) { locked { self.test = test } }
    func takeMoments() -> [SoundMoment] { locked { meter.takeMoments() } }
    func setBoost(_ value: Double, ceiling: Double) -> Bool { locked { meter.setBoost(value, ceiling: ceiling) } }

    /// A new session: forget the last one's peaks and timing.
    func reset() {
        locked {
            meter.reset()
            changeQueued = false
        }
    }

    func render(pcmBuffer: AVAudioPCMBuffer) {
        let (peak, energy, samples) = Self.measure(pcmBuffer)
        let now = ProcessInfo.processInfo.systemUptime
        let (notify, test) = locked { () -> (Bool, AppleDetectorTest?) in
            let changed = meter.hear(peak: peak, energy: energy, samples: samples, now: now) { Self.hear(pcmBuffer, &$0) }
            let notify = changed && !changeQueued
            if notify { changeQueued = true }
            return (notify, self.test)
        }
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

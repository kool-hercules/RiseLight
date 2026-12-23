import AVFoundation
import LiveKit
import LiveKitWebRTC

/// Reads the test sound's pitches back (web/worklets.js), so the measurements
/// know which moments of the nursery were decoded. Works before the volume, so
/// nothing needs to come out of a speaker.
final class PitchListener: NSObject, LKRTCAudioRenderer, @unchecked Sendable {
    struct Heard { let at: Double; let slot: Int; let rms: Double }
    private let lock = NSLock()
    private var window: [Float] = []
    private var heard: [Heard] = []
    private(set) var buffers = 0

    func render(pcmBuffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        buffers += 1
        let count = Int(pcmBuffer.frameLength)
        if let data = pcmBuffer.floatChannelData {
            window.append(contentsOf: UnsafeBufferPointer(start: data[0], count: count))
        } else if let data = pcmBuffer.int16ChannelData {
            let stride = pcmBuffer.stride
            for i in 0 ..< count { window.append(Float(data[0][i * stride]) / 32768) }
        }
        let rate = pcmBuffer.format.sampleRate
        while window.count >= 1024 {
            heard.append(analyse(window.prefix(1024), rate))
            window.removeFirst(512)
        }
        if heard.count > 40000 { heard.removeFirst(10000) }
    }

    func take(from: Double, to: Double) -> [Heard] {
        lock.lock()
        defer { lock.unlock() }
        return heard.filter { $0.at > from && $0.at <= to }
    }

    private func analyse(_ samples: ArraySlice<Float>, _ rate: Double) -> Heard {
        let energy = samples.reduce(0) { $0 + Double($1 * $1) }
        var best = -1, most = 0.0
        if energy > 0.01 {
            for slot in 0 ..< 64 {
                let k = Float(2 * cos(2 * Double.pi * Double(600 + slot * 60) / rate))
                var a: Float = 0, b: Float = 0
                for x in samples { let c = x + k * a - b; b = a; a = c }
                let power = Double(a * a + b * b - k * a * b)
                if power > most { most = power; best = slot }
            }
        }
        return Heard(at: Date().timeIntervalSince1970 * 1000, slot: energy > 0 && most / (energy * 512) > 0.35 ? best : -1, rms: (energy / 1024).squareRoot())
    }
}

/// LiveKit's own renderer protocol has the same method under another
/// Objective-C name, so one class can't be both.
final class LiveKitTap: NSObject, AudioRenderer, @unchecked Sendable {
    private let listener: PitchListener
    init(_ listener: PitchListener) { self.listener = listener }
    func render(pcmBuffer: AVAudioPCMBuffer) { listener.render(pcmBuffer: pcmBuffer) }
}

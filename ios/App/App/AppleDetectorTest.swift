import AVFoundation
import SoundAnalysis
import UIKit

/// Finds out whether Apple's own sound classifier works while the phone is
/// locked, which only a real iPhone can show: developers report that it stops
/// there. It decides nothing about a loud room. Someone has to start it from a
/// place that isn't on any screen (CAPACITOR.md), and it ends by itself.
///
/// If it does work, it can take the place of `PitchDetector`.
final class AppleDetectorTest: NSObject, SNResultsObserving, @unchecked Sendable {
    enum Phone: String, CaseIterable { case open, background, locked }

    static let lastsFor: TimeInterval = 600
    private static let sounds = ["baby_crying", "crying_sobbing"]

    /// About a second of sound. A classifier that can't keep up must not fill the
    /// memory of a phone that is monitoring.
    private static let mostWaiting = 100
    private let lock = NSLock()
    // Both only with the lock.
    private var waiting = 0
    private var isFinished = false

    private let queue = DispatchQueue(label: "com.riselight.app.detector-test", qos: .utility)
    // All of these only on the queue.
    private var phone = Phone.open
    private var analyzer: SNAudioStreamAnalyzer?
    private var format: AVAudioFormat?
    private var position: AVAudioFramePosition = 0
    private var brokenUntil: TimeInterval = 0
    private var heard: [Phone: Double] = [:]
    private var answers: [Phone: Int] = [:]
    private var cries: [Phone: Int] = [:]
    private var failures: [Phone: Int] = [:]
    private var lastFailure: String?
    private let began = ProcessInfo.processInfo.systemUptime

    var isOver: Bool { ProcessInfo.processInfo.systemUptime - began > Self.lastsFor }

    /// Once a second, from the monitor.
    @MainActor
    func look() {
        let app = UIApplication.shared
        // iOS says so about ten seconds after a phone with a passcode was locked.
        let now: Phone = !app.isProtectedDataAvailable ? .locked : app.applicationState == .background ? .background : .open
        queue.async { self.phone = now }
    }

    /// On the queue the sound is decoded on, which this must not hold up.
    func hear(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let isFull = waiting >= Self.mostWaiting
        let takes = !isFinished && waiting < Self.mostWaiting
        if takes { waiting += 1 }
        lock.unlock()
        guard takes else { return }
        guard let copy = Self.copy(buffer) else { return analyzed() }
        queue.async {
            self.analyze(copy)
            self.analyzed()
        }
    }

    private func analyzed() {
        lock.lock()
        waiting -= 1
        lock.unlock()
    }

    /// Lets go of the classifier. The numbers stay.
    func finish() {
        lock.lock()
        isFinished = true
        lock.unlock()
        queue.async { (self.analyzer, self.format) = (nil, nil) }
    }

    private static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return nil }
        copy.frameLength = buffer.frameLength
        let from = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: buffer.audioBufferList))
        for (to, from) in zip(UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList), from) {
            guard let source = from.mData, let target = to.mData else { return nil }
            memcpy(target, source, Int(min(to.mDataByteSize, from.mDataByteSize)))
        }
        return copy
    }

    private func analyze(_ buffer: AVAudioPCMBuffer) {
        heard[phone, default: 0] += Double(buffer.frameLength) / buffer.format.sampleRate
        guard !isOver, ProcessInfo.processInfo.systemUptime >= brokenUntil else { return }
        if analyzer == nil || format != buffer.format {
            let next = SNAudioStreamAnalyzer(format: buffer.format)
            do {
                let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
                request.windowDuration = CMTime(seconds: 3, preferredTimescale: 48_000)
                request.overlapFactor = 0.5
                try next.add(request, withObserver: self)
            } catch { return failed(error) }
            (analyzer, format, position) = (next, buffer.format, 0)
        }
        analyzer?.analyze(buffer, atAudioFramePosition: position)
        position += AVAudioFramePosition(buffer.frameLength)
    }

    private func failed(_ error: Error) {
        failures[phone, default: 0] += 1
        let error = error as NSError
        lastFailure = "\(error.domain) \(error.code)"
        // A request that failed is never used again; try with a new one.
        analyzer = nil
        brokenUntil = ProcessInfo.processInfo.systemUptime + 2
    }

    func request(_: SNRequest, didProduce result: SNResult) {
        let score = (result as? SNClassificationResult).map { result in
            Self.sounds.compactMap { result.classification(forIdentifier: $0)?.confidence }.max() ?? 0
        }
        queue.async {
            self.answers[self.phone, default: 0] += 1
            if let score, score >= 0.5 { self.cries[self.phone, default: 0] += 1 }
        }
    }

    func request(_: SNRequest, didFailWithError error: Error) {
        queue.async { self.failed(error) }
    }

    /// For each way the phone was: seconds of sound, and what came of them.
    func result(_ answer: @escaping ([String: Any]) -> Void) {
        queue.async {
            var values: [String: Any] = [:]
            for phone in Phone.allCases {
                values[phone.rawValue] = [
                    "seconds": Int(self.heard[phone] ?? 0), "answers": self.answers[phone] ?? 0,
                    "cries": self.cries[phone] ?? 0, "failures": self.failures[phone] ?? 0
                ]
            }
            values["lastFailure"] = self.lastFailure
            answer(values)
        }
    }
}

import AVFoundation

/// The app-wide AVAudioSession setup for each way RiseLight is used.
enum AudioSessionMode: String {
    /// Light sounds: playback only, so it plays with the ring/silent switch on
    /// silent and keeps playing when locked (UIBackgroundModes=audio).
    /// Bluetooth headphones (A2DP) route automatically, and the speaker takes
    /// over when they disconnect.
    case light
    /// The parent's nursery audio: the same playback session, but mixable, so
    /// a video or music in another app keeps playing alongside the nursery
    /// instead of interrupting it. Calls and Siri still do.
    case parent
    /// Acting as the nursery: the web view captures the microphone.
    case nursery

    private var category: AVAudioSession.Category {
        self == .nursery ? .playAndRecord : .playback
    }

    private var options: AVAudioSession.CategoryOptions {
        switch self {
        case .light: []
        case .parent: [.mixWithOthers]
        case .nursery: [.defaultToSpeaker, .allowBluetoothHFP]
        }
    }

    /// The mode the app last asked for: what a media-services reset restores.
    private(set) static var intended: AudioSessionMode = .light

    /// True until the first `apply`, and after a successful `deactivate()` until
    /// the next: nothing should activate the session (a media-services reset,
    /// say) meanwhile.
    private(set) static var isDeactivated = true

    /// Applies the mode unless the session is already in it. Compares the live
    /// session (not a cached value), since iOS, WebKit and media-services
    /// resets can change the category behind our back.
    /// False only when something more important (a phone call) holds the audio;
    /// any other failure is ours, and must not pass for a call.
    @discardableResult
    static func apply(_ mode: AudioSessionMode, force: Bool = false) -> Bool {
        intended = mode
        isDeactivated = false
        let session = AVAudioSession.sharedInstance()
        guard force || session.category != mode.category || session.categoryOptions != mode.options else { return true }
        do {
            try session.setCategory(mode.category, mode: .default, options: mode.options)
            try session.setActive(true)
            return true
        } catch {
            // Non-fatal: audio just won't survive backgrounding.
            print("RiseLight: failed to configure audio session for \(mode): \(error)")
            return (error as NSError).code != AVAudioSession.ErrorCode.insufficientPriority.rawValue
        }
    }

    /// Sets the mode's category without activating the session, so nothing
    /// else is interrupted until something actually plays (WebKit activates it
    /// for a light sound). Leaves `isDeactivated` as it is.
    static func prepare(_ mode: AudioSessionMode) {
        intended = mode
        let session = AVAudioSession.sharedInstance()
        guard session.category != mode.category || session.categoryOptions != mode.options else { return }
        do {
            try session.setCategory(mode.category, mode: .default, options: mode.options)
        } catch {
            print("RiseLight: failed to set audio category for \(mode): \(error)")
        }
    }

    /// Gives the audio session back (other apps' audio resumes) without
    /// touching its category. iOS refuses while audio I/O is still running
    /// (a WebRTC engine shutting down, say): returns false then, so the caller
    /// can retry once that I/O has stopped.
    @discardableResult
    static func deactivate() -> Bool {
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            isDeactivated = true
            return true
        } catch {
            print("RiseLight: failed to deactivate the audio session: \(error)")
            return false
        }
    }

    /// After a media-services reset (which drops the category): restores the
    /// intended mode, reactivating only if the session had not been given back.
    static func restoreAfterReset() {
        if isDeactivated {
            prepare(intended)
        } else {
            apply(intended, force: true)
        }
    }
}

/// Short WAV clips generated in memory, so no audio resources ship.
enum ToneClip {
    private static let sampleRate = 22_050

    /// A two-tone alert pattern (about 1.6s) meant to loop.
    static func alarm() -> Data {
        var samples: [Int16] = []
        let beep: (Double, Double) -> Void = { frequency, seconds in
            let count = Int(Double(sampleRate) * seconds)
            for index in 0 ..< count {
                // Short fade in/out avoids clicks.
                let edge = min(1, Double(min(index, count - index)) / 220)
                let value = sin(2 * .pi * frequency * Double(index) / Double(sampleRate)) * 0.9 * edge
                samples.append(Int16(value * Double(Int16.max)))
            }
        }
        let gap: (Double) -> Void = { seconds in
            samples.append(contentsOf: repeatElement(0, count: Int(Double(sampleRate) * seconds)))
        }
        beep(880, 0.22); gap(0.08); beep(660, 0.22); gap(0.08)
        beep(880, 0.22); gap(0.08); beep(660, 0.22); gap(0.5)
        return wav(samples)
    }

    /// One second of silence, looped to keep the app running in the background
    /// while there is nothing else to play (between a drop and the alarm).
    static func silence() -> Data {
        wav([Int16](repeating: 0, count: sampleRate))
    }

    private static func wav(_ samples: [Int16]) -> Data {
        var data = Data()
        func append<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        let payload = samples.count * 2
        data.append(contentsOf: Array("RIFF".utf8)); append(UInt32(36 + payload))
        data.append(contentsOf: Array("WAVE".utf8))
        data.append(contentsOf: Array("fmt ".utf8)); append(UInt32(16)); append(UInt16(1)); append(UInt16(1))
        append(UInt32(sampleRate)); append(UInt32(sampleRate * 2)); append(UInt16(2)); append(UInt16(16))
        data.append(contentsOf: Array("data".utf8)); append(UInt32(payload))
        samples.forEach { append($0) }
        return data
    }
}

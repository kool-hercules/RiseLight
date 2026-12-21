import Foundation

/// What the parent's phone knows about whether it can hear the nursery.
public struct ListeningSnapshot: Equatable {
    public var connected: Bool
    /// The nursery's microphone is subscribed (we receive it).
    public var microphoneSubscribed: Bool
    /// The nursery muted its microphone.
    public var microphoneMuted: Bool
    /// The audio engine that plays the nursery is actually running.
    public var playoutRunning: Bool
    /// iOS has taken the audio session (a call). Playback is expected to be
    /// stopped then; the "paused" notification covers it, not the drop alarm.
    public var interrupted: Bool

    public init(connected: Bool, microphoneSubscribed: Bool, microphoneMuted: Bool, playoutRunning: Bool, interrupted: Bool) {
        self.connected = connected
        self.microphoneSubscribed = microphoneSubscribed
        self.microphoneMuted = microphoneMuted
        self.playoutRunning = playoutRunning
        self.interrupted = interrupted
    }

    /// Healthy only when sound can actually reach the parent: a subscription
    /// without a running engine is silence, however often it is restored.
    public var isHearingNursery: Bool {
        connected && microphoneSubscribed && !microphoneMuted && (playoutRunning || interrupted)
    }
}

import Foundation

/// What the parent's phone knows about whether it can hear the nursery.
public struct ListeningSnapshot: Equatable {
    public var connected: Bool
    /// The nursery is in the room, sending its microphone.
    public var microphonePublished: Bool
    /// The nursery's microphone is subscribed (we receive it).
    public var microphoneSubscribed: Bool
    /// The nursery muted its microphone.
    public var microphoneMuted: Bool
    /// Audio is arriving from the nursery (`SoundEvidence`).
    public var soundArriving: Bool
    /// What arrives comes from a live microphone, not a dead one.
    public var microphoneAlive: Bool
    /// The audio engine that plays the nursery is actually running.
    public var playoutRunning: Bool
    /// Something else holds the audio session (a call). Playback, and with it
    /// this phone's side of the subscription, is expected to be stopped then:
    /// the "paused" notification covers it, not the drop alarm. A nursery that
    /// is itself gone, or has muted its microphone, is still a drop.
    public var interrupted: Bool

    public init(connected: Bool, microphonePublished: Bool, microphoneSubscribed: Bool, microphoneMuted: Bool, soundArriving: Bool, microphoneAlive: Bool, playoutRunning: Bool, interrupted: Bool) {
        self.connected = connected
        self.microphonePublished = microphonePublished
        self.microphoneSubscribed = microphoneSubscribed
        self.microphoneMuted = microphoneMuted
        self.soundArriving = soundArriving
        self.microphoneAlive = microphoneAlive
        self.playoutRunning = playoutRunning
        self.interrupted = interrupted
    }

    /// Healthy only when the nursery's sound actually reaches the parent: being
    /// connected and subscribed is not proof, and neither is a running engine.
    public var isHearingNursery: Bool {
        connected && microphonePublished && !microphoneMuted
            && (interrupted || (microphoneSubscribed && soundArriving && microphoneAlive && playoutRunning))
    }

    /// Its sound really arrives, also during a call. One that was lost before
    /// the call isn't back just because nothing can be heard now.
    public var provesSound: Bool { isHearingNursery && soundArriving && microphoneAlive }

    /// The nursery is in the room and says it is sending sound, so not hearing
    /// any must alarm, even if this phone has never heard it or can't subscribe.
    public var expectsSound: Bool {
        connected && microphonePublished && !microphoneMuted && !interrupted
    }
}

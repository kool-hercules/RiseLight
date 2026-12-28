import Foundation

/// Which side a lost sound is blamed on in the notification. It sends a parent
/// to one device, so it names one only when that is certain.
public enum LossCause: Equatable {
    /// The nursery is gone, or sends nothing or only digital silence.
    case nursery
    /// This phone has had no network for as long as the sound has been gone.
    case phone
    /// Anything else: this phone is connecting or moving to another connection,
    /// gets nothing and can't tell why, or doesn't play what it gets.
    case unclear

    /// How long a nursery or its microphone has to be missing on a connection.
    /// One that streamed over the home Wi-Fi joins LiveKit only when called, so
    /// a phone that has just moved there may be connected before it.
    static let missingAfter: TimeInterval = 15
    /// iOS may say that the network is gone some seconds after the sound went.
    static let networkDelay: TimeInterval = 5
    /// Sound that comes and goes may have been heard a moment ago, so a network
    /// that has just gone isn't what the alarm is about.
    static let networkGoneAtLeast: TimeInterval = 15

    /// - Parameters:
    ///   - networkGoneFor: nil while this phone has a network.
    ///   - soundGoneFor: since the room was last heard, or began to be expected.
    ///   - missingFor: how long this phone has been connected without a nursery
    ///     that has a microphone; nil if there is one, or while not connected.
    ///   - nurseryCutOff: the server says that it gets nothing from the nursery either.
    ///   - snapshot: nil while not connected, or without a nursery.
    public static func of(
        networkGoneFor: TimeInterval?, soundGoneFor: TimeInterval, missingFor: TimeInterval?, nurseryCutOff: Bool,
        evidence: SoundEvidence, snapshot: ListeningSnapshot?, now: TimeInterval
    ) -> LossCause {
        if let networkGoneFor {
            return networkGoneFor >= networkGoneAtLeast && networkGoneFor + networkDelay >= soundGoneFor ? .phone : .unclear
        }
        if let missingFor { return missingFor >= missingAfter ? .nursery : .unclear }
        guard let snapshot else { return .unclear }
        if snapshot.microphoneMuted { return .nursery }
        guard snapshot.microphoneSubscribed else { return .unclear }
        // Not `isMicrophoneAlive`: that also ends when this phone stops decoding.
        if evidence.isArriving(now: now) { return evidence.isMicrophoneSilent(now: now) ? .nursery : .unclear }
        // This phone's reception can lose it all as well.
        return nurseryCutOff ? .nursery : .unclear
    }
}

import Foundation

/// Which side a lost sound is blamed on in the notification. It sends a parent
/// to one device, so it names one only when that is certain.
public enum LossCause: Equatable {
    /// This phone is connected and nothing comes from the nursery.
    case nursery
    /// This phone has no network.
    case phone
    /// This phone is connecting or moving to another connection, or what is
    /// missing is on its own side. The iPad may as well have stopped.
    case unclear

    /// A connection younger than this may simply not have brought any sound yet.
    static let settling: TimeInterval = 5

    /// `connectedFor` is nil while not connected; `snapshot` is nil while the
    /// nursery isn't there.
    public static func of(networkAvailable: Bool, connectedFor: TimeInterval?, snapshot: ListeningSnapshot?) -> LossCause {
        guard networkAvailable else { return .phone }
        guard let connectedFor, connectedFor >= settling else { return .unclear }
        guard let snapshot, snapshot.microphonePublished, !snapshot.microphoneMuted else { return .nursery }
        // It sends, but this phone doesn't receive it, or doesn't play it.
        guard snapshot.microphoneSubscribed else { return .unclear }
        return snapshot.soundArriving && snapshot.microphoneAlive ? .unclear : .nursery
    }
}

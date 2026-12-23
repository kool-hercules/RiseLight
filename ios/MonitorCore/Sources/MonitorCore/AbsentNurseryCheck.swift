import Foundation

/// When to ask the server for the room again because no nursery is in it.
///
/// A room can be removed (or moved on) between this phone being let in and
/// joining, which leaves it alone in an old room that nobody will close for it.
/// Asking again says which: another room to join, or that the nursery was
/// removed. Well before the drop alarm, which is for a nursery that failed.
/// Once per absence, so one that is just switched off isn't asked about all night.
public struct AbsentNurseryCheck {
    private let delay: TimeInterval
    private var absentSince: TimeInterval?
    private var asked = false

    public init(after delay: TimeInterval = 10) {
        self.delay = delay
    }

    /// True when it is time to ask. Call about once a second.
    public mutating func update(connected: Bool, nurseryInRoom: Bool, now: TimeInterval) -> Bool {
        if connected, nurseryInRoom { asked = false }
        guard connected, !nurseryInRoom, !asked else {
            absentSince = nil
            return false
        }
        let since = absentSince ?? now
        absentSince = since
        guard now - since >= delay else { return false }
        asked = true
        absentSince = nil
        return true
    }

    public mutating func reset() {
        absentSince = nil
        asked = false
    }
}

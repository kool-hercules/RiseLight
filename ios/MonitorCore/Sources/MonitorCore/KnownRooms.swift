import Foundation

/// The rooms this phone has heard, or that the parent chose, so the drop
/// alarm can be armed from the start the next time monitoring opens one of
/// them: after a relaunch the parent expects sound from it, and silence must
/// alarm rather than wait as for a nursery that was never on.
///
/// Belongs to one paired device; another device ID starts from nothing.
public struct KnownRooms: Codable, Equatable {
    public private(set) var deviceId: String
    private var rooms: Set<String> = []

    public init(deviceId: String) {
        self.deviceId = deviceId
    }

    /// What was stored, if it is readable and belongs to this device.
    public init(stored: Data?, deviceId: String) {
        if let stored, let known = try? JSONDecoder().decode(KnownRooms.self, from: stored), known.deviceId == deviceId {
            self = known
        } else {
            self.init(deviceId: deviceId)
        }
    }

    public var data: Data? { try? JSONEncoder().encode(self) }

    /// `nurseryId` is nil when the app asked for the home nursery without
    /// naming one, which is what families with a single nursery do.
    public func contains(_ nurseryId: String?) -> Bool {
        rooms.contains(Self.key(nurseryId))
    }

    /// Returns whether this added anything worth storing.
    @discardableResult
    public mutating func insert(_ nurseryId: String?) -> Bool {
        rooms.insert(Self.key(nurseryId)).inserted
    }

    /// Whether monitoring that opens this room must arm the drop alarm from the
    /// start: the parent chose it, now or before a relaunch, or has heard it.
    /// The app names a room only when the parent chose it, so a name alone is
    /// enough, whatever was playing before (nothing, after a removal).
    /// Remembers a chosen room.
    public mutating func armsFromStart(_ nurseryId: String?) -> Bool {
        if nurseryId != nil { insert(nurseryId) }
        return contains(nurseryId)
    }

    /// The room was removed from the family.
    public mutating func remove(_ nurseryId: String?) {
        rooms.remove(Self.key(nurseryId))
    }

    private static func key(_ nurseryId: String?) -> String {
        nurseryId?.lowercased() ?? "home"
    }
}

import Foundation

/// What this phone keeps about direct streaming between launches: that our server
/// said it is on for this family's iPhone apps. With it, the next start tries
/// direct before asking for a media token, which would bring the iPad into
/// LiveKit for nothing. Like utils/direct/homeRoom.ts.
public struct DirectMemory: Codable, Equatable {
    public struct Home: Codable, Equatable {
        public let id: String
        /// Nil while it is the family's only nursery, which warnings don't name.
        public let name: String?

        public init(id: String, name: String?) {
            self.id = id
            self.name = name
        }
    }

    public let deviceId: String
    /// The room this phone opens when none is chosen, once known.
    public var home: Home?
    /// It last played through LiveKit: don't wait for direct first.
    public var isAway = false
    /// This family had no LiveKit: direct is all there is. Nil in what older builds stored.
    public var isHomeOnly: Bool?

    public init(deviceId: String, home: Home? = nil) {
        self.deviceId = deviceId
        self.home = home
    }

    /// Nil if it is off, or was another pairing's.
    public init?(stored: Data?, deviceId: String) {
        guard let stored, let memory = try? JSONDecoder().decode(DirectMemory.self, from: stored), memory.deviceId == deviceId else { return nil }
        self = memory
    }

    public var data: Data? { try? JSONEncoder().encode(self) }

    /// The room to try, for the one asked for (nil: the home nursery).
    public func room(for nurseryId: String?) -> Home? { nurseryId.map { Home(id: $0, name: nil) } ?? home }
}

/// The volume the parent chose for each room: a linear gain, 1 (as sent) to 10.
/// Kept for the room, not for its connection, so whatever plays it next starts at it.
public struct RoomBoosts: Equatable {
    /// For a room without one of its own. A page from before rooms had their own sets only this.
    private var general: Double = 1
    private var own: [String: Double] = [:]

    public init() {}

    public mutating func set(_ gain: Double, for room: String?) {
        if let room { own[room] = gain } else { general = gain }
    }

    /// Nil: which room it is isn't known yet.
    public func gain(for room: String?) -> Double { room.flatMap { own[$0] } ?? general }

    /// The highest level that one room may reach (`BoostGuard.ceiling`). WebRTC
    /// keeps the sum of the rooms that one engine plays under full scale, but
    /// nobody does so for two engines: then each gets half.
    public static func ceiling(engines: Int) -> Double { BoostGuard.fullCeiling / Double(max(1, engines)) }
}

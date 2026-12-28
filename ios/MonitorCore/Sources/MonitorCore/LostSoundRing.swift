import Foundation

/// Whether this device may make a noise about lost sound, and which. The parent
/// chooses the ring on each device; until they do, it is off. A nursery never
/// makes any: it lies next to the baby.
///
/// Kept in the app, so it holds while the web view is frozen or reloads.
public struct LostSoundRing: Codable, Equatable {
    /// "Ring if the sound stays gone for 2 minutes".
    public var isEnabled = false
    /// The device is set up as a nursery.
    public var isNursery = false

    public init() {}

    public init(stored: Data?) {
        self = stored.flatMap { try? JSONDecoder().decode(LostSoundRing.self, from: $0) } ?? LostSoundRing()
    }

    /// One value that can't be read doesn't cost the other.
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        isEnabled = (try? values.decode(Bool.self, forKey: .isEnabled)) ?? false
        isNursery = (try? values.decode(Bool.self, forKey: .isNursery)) ?? false
    }

    public var data: Data? { try? JSONEncoder().encode(self) }

    /// `isCapturing`: the nursery's own screen is open, whatever is stored.
    public func rings(isCapturing: Bool) -> Bool { isEnabled && !isNursery && !isCapturing }

    /// Whether notifications come with iOS's sound. Not on an iPad: it may lie
    /// next to the baby without being the nursery.
    public func notificationsSound(isPad: Bool, isCapturing: Bool) -> Bool { !isPad && !isNursery && !isCapturing }
}

import Foundation

/// The wording of the parent's notifications. `room` is the nursery's name when
/// the family has more than one, so an alert always says which room it is
/// about; nil keeps the wording families with one nursery have always had.
public struct MonitorAlertText: Equatable {
    public let title: String
    public let body: String

    /// How a warning about all of these rooms at once names them; nil without names.
    public static func names(_ rooms: [String?]) -> String? {
        let named = rooms.compactMap { $0 }
        guard let last = named.last else { return nil }
        return named.count == 1 ? last : "\(named.dropLast().joined(separator: ", ")) and \(last)"
    }

    /// The nursery or the connection has been gone for 30 seconds.
    public static func lost(room: String?, cause: LossCause) -> MonitorAlertText {
        let body: String
        switch cause {
        case .nursery:
            body = room.map { "No sound is coming from \($0). Check the device in that room." }
                ?? "The nursery stopped sending audio. Check the nursery device."
        case .phone:
            body = "This phone lost its connection to \(room ?? "the nursery")."
        case .unclear:
            body = "This phone gets no sound from \(room ?? "the nursery"). Check the device in \(room == nil ? "the nursery" : "that room") and this phone's connection."
        }
        return MonitorAlertText(title: room.map { "\($0): monitor lost" } ?? "Nursery monitor lost", body: body)
    }

    /// The room is loud, or still is five minutes later. Says nothing about the
    /// child: this can't tell crying from other noise for certain.
    public static func loud(room: String?, _ alert: LoudAlerts.Alert) -> MonitorAlertText {
        MonitorAlertText(
            title: "\(room ?? "The nursery") is \(alert == .loud ? "loud" : "still loud")",
            body: "Open RiseLight to look and listen."
        )
    }

    /// Background sound is off and the app left the foreground.
    public static func suspended(room: String?) -> MonitorAlertText {
        MonitorAlertText(
            title: room.map { "\($0): monitor paused" } ?? "Nursery monitor paused",
            body: "Background sound is off, so RiseLight only listens while it is open. Open RiseLight to resume, or turn Background sound on."
        )
    }

    /// iOS stopped the app.
    public static func stopped(room: String?) -> MonitorAlertText {
        MonitorAlertText(
            title: room.map { "\($0): monitor stopped" } ?? "Nursery monitor stopped",
            body: "RiseLight is no longer running, so this phone is not listening to \(room ?? "the nursery"). Open RiseLight to resume."
        )
    }

    /// A call or Siri holds the audio.
    public static func interrupted(room: String?) -> MonitorAlertText {
        MonitorAlertText(
            title: room.map { "\($0): audio paused" } ?? "Nursery audio paused",
            body: "A call or Siri is using the audio. It resumes when that ends; otherwise open RiseLight."
        )
    }

    /// The family removed this nursery; the phone may still watch others.
    /// `stillListening` names the rooms this phone goes on with.
    public static func nurseryRemoved(room: String?, stillListening: String? = nil) -> MonitorAlertText {
        MonitorAlertText(
            title: room.map { "\($0) was removed" } ?? "Nursery removed",
            body: stillListening.map { "Your family removed \(room ?? "a nursery") from RiseLight. This phone is still listening to \($0)." } ?? "Your family removed \(room ?? "this nursery") from RiseLight, so this phone is not listening to any room. Open RiseLight to choose another."
        )
    }

    /// This phone never got to the room, and has stopped trying.
    public static func outOfReach(room: String?, _ why: HomePath.OutOfReach) -> MonitorAlertText {
        switch why {
        case .away:
            return MonitorAlertText(
                title: "Can’t reach the iPad in \(room ?? "the nursery")",
                body: "This phone is not listening. Open RiseLight when it is on the same Wi-Fi. A guest network doesn’t count."
            )
        case .full:
            return MonitorAlertText(
                title: "Two phones are already watching \(room ?? "the nursery")",
                body: "This phone is not listening. Stop one of them, then open RiseLight again."
            )
        case .notAllowed:
            return MonitorAlertText(
                title: "RiseLight can’t use your Wi-Fi",
                body: "This phone is not listening to \(room ?? "the nursery"). Turn on Local Network in Settings > Apps > RiseLight, then open RiseLight."
            )
        }
    }

    /// The family removed this phone: every room at once, so none is named.
    public static let removed = MonitorAlertText(
        title: "Nursery monitor stopped",
        body: "This phone no longer has access to the nursery, so it is not listening. Ask the family to invite it again."
    )
}

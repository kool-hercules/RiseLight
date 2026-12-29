import Foundation

/// When a loud room is worth telling the parent about: once, once more if it is
/// still loud five minutes later, and then not until it has been calm for five
/// minutes. One for each room.
public struct LoudAlerts: Equatable {
    public enum Alert: Equatable {
        case loud, stillLoud
    }

    static let remindAfter: TimeInterval = 300
    static let calm: TimeInterval = 300

    private var toldAt: TimeInterval?
    private var hasReminded = false
    private var lastLoud = -TimeInterval.infinity

    public init() {}

    /// Once a second or so. A room that is lost isn't loud: nothing is known of it.
    public mutating func look(isLoud: Bool, now: TimeInterval) -> Alert? {
        guard isLoud else { return nil }
        if now - lastLoud >= Self.calm { self = LoudAlerts() }
        lastLoud = now
        guard let toldAt else {
            self.toldAt = now
            return .loud
        }
        guard !hasReminded, now - toldAt >= Self.remindAfter else { return nil }
        hasReminded = true
        return .stillLoud
    }
}

/// Everything about one room being loud, from its sound to the alert. Fed only
/// while the room is heard, so a loss, a reconnect or a call can neither make a
/// room loud nor be hidden by it.
public struct LoudWatch: Equatable {
    /// Not heard for this long, the room has to be got to know afresh.
    static let forgetAfter: TimeInterval = 10

    private var rule = LoudRule()
    private var alerts = LoudAlerts()
    private var lastHeard: TimeInterval?

    public private(set) var isLoud = false

    public init() {}

    /// Once a second. `isHeard`: its real sound arrives and plays, muted or not,
    /// and it isn't counted as lost.
    public mutating func look(_ moments: [SoundMoment], isHeard: Bool, now: TimeInterval) -> LoudAlerts.Alert? {
        if let lastHeard, now - lastHeard > Self.forgetAfter { rule = LoudRule() }
        guard isHeard else {
            if lastHeard == nil { rule = LoudRule() }
            isLoud = false
            return nil
        }
        lastHeard = now
        rule.hear(moments)
        isLoud = rule.isLoud
        return alerts.look(isLoud: isLoud, now: now)
    }
}

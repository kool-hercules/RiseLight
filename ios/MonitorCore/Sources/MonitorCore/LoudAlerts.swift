import Foundation

/// When a loud room is worth telling the parent about: once, and once more if it
/// is still loud five minutes later. Then other noise says nothing until the room has been
/// calm for five minutes, and crying at most every half hour. Crying counts for
/// itself: whatever other noise there was, it is told. One for each room.
public struct LoudAlerts: Equatable {
    public enum Alert: Equatable {
        case loud, stillLoud
    }

    static let remindAfter: TimeInterval = 300
    static let calm: TimeInterval = 300
    /// Crying that never stops, or noise taken for it, mustn't silence the rest of the night.
    static let cryingAgainAfter: TimeInterval = 1800
    /// Never two alerts of a room closer than this, whatever happened between them. The second one waits.
    static let apart: TimeInterval = 60

    private struct Spell: Equatable {
        var toldAt: TimeInterval?
        var times = 0
        var last = -TimeInterval.infinity

        mutating func goesOn(_ now: TimeInterval) {
            if now - last >= LoudAlerts.calm { self = Spell() }
            last = now
        }

        mutating func told(_ now: TimeInterval) {
            toldAt = now
            times += 1
        }
    }

    /// Any sound, crying too.
    private var any = Spell()
    private var crying = Spell()
    private var lastAlert: TimeInterval?

    public init() {}

    /// What was told no longer stands: what is loud now is told again, but no sooner than `apart` allows.
    mutating func startAfresh() {
        (any, crying) = (Spell(), Spell())
    }

    /// Once a second or so, with what the room is loud with, if it is.
    public mutating func look(_ sound: LoudRule.Sound?, now: TimeInterval) -> Alert? {
        guard let sound else { return nil }
        any.goesOn(now)
        if sound == .crying { crying.goesOn(now) }
        if let lastAlert, now - lastAlert < Self.apart { return nil }
        let spell = sound == .crying ? crying : any
        if let toldAt = spell.toldAt {
            switch spell.times {
            case 1: guard now - toldAt >= Self.remindAfter else { return nil }
            default: guard sound == .crying, now - toldAt >= Self.cryingAgainAfter else { return nil }
            }
        }
        lastAlert = now
        any.told(now)
        if sound == .crying { crying.told(now) }
        return spell.toldAt == nil ? .loud : .stillLoud
    }
}

/// Everything about one room being loud, from its sound to the alert. Fed only
/// while the room is heard, so a loss, a reconnect or a call can neither make a
/// room loud nor be hidden by it.
public struct LoudWatch: Equatable {
    /// What is known of the room this second.
    public struct Room: Equatable {
        /// Its real sound arrives, muted here or not.
        var isPresent: Bool
        /// The parent was told that its sound is lost, or will be: that comes first.
        var isLost: Bool
        /// A call or Siri has the sound.
        var isInCall: Bool
        /// The parent has the app in front of them, which shows that the room is loud.
        var isShown: Bool
        /// A parent talks to it, so this isn't its sound (`TalkCover`).
        var isCovered: Bool

        public init(isPresent: Bool, isLost: Bool, isInCall: Bool, isShown: Bool, isCovered: Bool = false) {
            (self.isPresent, self.isLost, self.isInCall, self.isShown, self.isCovered) = (isPresent, isLost, isInCall, isShown, isCovered)
        }
    }

    /// Not heard for this long, the room's last minute says nothing any more.
    static let forgetAfter: TimeInterval = 10

    private var rule = LoudRule()
    private var alerts = LoudAlerts()
    private var lastHeard: TimeInterval?

    public private(set) var isLoud = false

    public init() {}

    /// Once a second.
    public mutating func look(_ moments: [SoundMoment], in room: Room, now: TimeInterval) -> LoudAlerts.Alert? {
        if let lastHeard, now - lastHeard > Self.forgetAfter {
            rule.forgetRecent()
            self.lastHeard = nil
        }
        // Lost or open, what was told of it has been taken down. If it is loud after that, it is told again.
        if room.isLost || room.isShown { alerts.startAfresh() }
        guard room.isPresent, !room.isLost, !room.isInCall else {
            isLoud = false
            return nil
        }
        lastHeard = now
        // What was learned of the room holds, and what comes after the talk goes on from there.
        guard !room.isCovered else {
            isLoud = false
            return nil
        }
        rule.hear(moments)
        isLoud = rule.isLoud
        return room.isShown ? nil : alerts.look(rule.sound, now: now)
    }
}

import Foundation

/// A parent holds the page's talk button for one room. That room isn't heard on
/// this phone meanwhile, or the phone would send its sound back to it. Says what
/// to do; `NurseryAudioController` does it.
///
/// The page says when it starts and ends. If it no longer can (it was reloaded or
/// ended by iOS under the parent's finger), this ends by itself: a room must never
/// stay silent without anybody knowing.
///
/// The page records in WebKit's audio session, not in the app's. iOS may still
/// take the sound from every room for it, and needn't say when that is over. So
/// after each talk the sound is taken back, whatever iOS said, until it plays.
public struct TalkTurn: Equatable {
    public enum Action: Equatable {
        /// Only this room is silent on this phone.
        case hush(String)
        case unhush
        /// It ended here, not on the page: the page's microphone has to go off too.
        case microphoneOff
        /// Activate the audio session again and start what plays in it.
        case takeSoundBack
        /// It doesn't come back: tell the parent.
        case warn
    }

    /// A little more than the page allows itself (TALK_LIMIT_MS).
    public static let limit: TimeInterval = 65
    /// WebKit lets go of the microphone a moment after it is told to, so a sound
    /// that is back at once may go again: it is taken back at these times in any case.
    static let always: [TimeInterval] = [1, 3]
    /// As long as it isn't back, it is tried every second, and then told, which takes
    /// another 15 seconds unless iOS said that the sound was taken (`warnInterrupted`).
    static let patience: TimeInterval = 10
    /// A talk that ended this recently may still be what took the sound.
    static let aftermath: TimeInterval = 5

    public private(set) var nurseryId: String?
    private var since: TimeInterval = 0
    /// Nil once the sound is back for good, or the parent was told.
    private var returningSince: TimeInterval?
    private var looked: TimeInterval = 0
    private var endedAt: TimeInterval?

    public init() {}

    /// The parent holds the button. `canTalk`: the rooms play here, and nothing
    /// has taken their sound. Without that there is no talk, and no microphone.
    public mutating func begin(_ nurseryId: String, canTalk: Bool, now: TimeInterval) -> [Action] {
        var actions = end(now: now)
        guard canTalk else {
            endedAt = now
            returningSince = now
            looked = now
            return actions + [.microphoneOff]
        }
        self.nurseryId = nurseryId
        since = now
        returningSince = nil
        // The next talk may take it at once.
        actions.removeAll { $0 == .takeSoundBack }
        return actions + [.hush(nurseryId)]
    }

    /// The parent let go.
    public mutating func end(now: TimeInterval) -> [Action] {
        guard nurseryId != nil else { return [] }
        nurseryId = nil
        endedAt = now
        returningSince = now
        looked = now
        return [.unhush, .takeSoundBack]
    }

    /// The app is left or stopped, or the page has forgotten it.
    public mutating func cut(now: TimeInterval) -> [Action] {
        nurseryId == nil ? [] : [.microphoneOff] + end(now: now)
    }

    /// Something took the sound of every room: a call, or the page's own
    /// microphone. Just then it can't be had back; `look` tries in a second.
    public mutating func soundTaken(now: TimeInterval) -> [Action] {
        if isAround(now: now), nurseryId == nil { returningSince = now }
        return cut(now: now).filter { $0 != .takeSoundBack }
    }

    /// Whether what happens to the sound now may be a talk's doing, so that
    /// nobody may ever say that it is over.
    public func isAround(now: TimeInterval) -> Bool {
        nurseryId != nil || endedAt.map { now - $0 <= Self.aftermath } ?? false
    }

    /// Once a second. `isSoundBack`: nothing holds the audio, and the app plays.
    public mutating func look(isSoundBack: Bool, now: TimeInterval) -> [Action] {
        if nurseryId != nil { return now - since > Self.limit ? cut(now: now) : [] }
        guard let returningSince else { return [] }
        let before = looked - returningSince
        let after = now - returningSince
        looked = now
        if !isSoundBack {
            guard after >= Self.patience else { return [.takeSoundBack] }
            self.returningSince = nil
            return [.takeSoundBack, .warn]
        }
        let isDue = Self.always.contains { before < $0 && after >= $0 }
        if after >= Self.always.last! { self.returningSince = nil }
        return isDue ? [.takeSoundBack] : []
    }
}

import XCTest
@testable import MonitorCore

/// The iPhone's sound as iOS may treat it, and what NurseryAudioController does with it.
private struct Phone {
    var turn = TalkTurn()
    var interruption = InterruptionTracker()
    var isMicrophoneOn = false
    var hushed: String?
    /// The app plays. iOS can stop that without a word.
    var plays = true
    /// Until then something else holds the audio session, and it can't be activated.
    var heldUntil = -TimeInterval.infinity
    var warnedAt: TimeInterval?
    var tries: [TimeInterval] = []

    mutating func perform(_ actions: [TalkTurn.Action], _ now: TimeInterval) {
        for action in actions {
            switch action {
            case let .hush(room): hushed = room
            case .unhush: hushed = nil
            case .microphoneOff: isMicrophoneOn = false
            case .takeSoundBack: activate(now)
            case .warn: if interruption.foundHeld(now: now) { warnedAt = now }
            }
        }
    }

    mutating func activate(_ now: TimeInterval) {
        tries.append(now)
        if now >= heldUntil {
            interruption.ended()
            plays = true
            warnedAt = nil
        } else if interruption.foundHeld(now: now) {
            warnedAt = now
        }
    }

    mutating func press(_ room: String, _ now: TimeInterval) {
        isMicrophoneOn = true
        perform(turn.begin(room, canTalk: !interruption.isInterrupted, now: now), now)
    }

    mutating func letGo(_ now: TimeInterval) {
        isMicrophoneOn = false
        perform(turn.end(now: now), now)
    }

    /// As `interruptionBegan` does.
    mutating func interrupted(_ now: TimeInterval) {
        plays = false
        if turn.isAround(now: now) { interruption.foundHeld(now: now) } else { interruption.announced(now: now) }
        perform(turn.soundTaken(now: now), now)
        warnedAt = now
    }

    /// As `onTick` and `ensureAudioRunning` do.
    mutating func tick(_ now: TimeInterval) {
        perform(turn.look(isSoundBack: plays && !interruption.isInterrupted, now: now), now)
        if interruption.isInterrupted, interruption.shouldProbe(now: now) { activate(now) }
    }

    /// The first second at which the rooms play again.
    mutating func soundBack(from: Int, to: Int = 400) -> Int? {
        for second in from ... to {
            tick(TimeInterval(second))
            if plays, !interruption.isInterrupted { return second }
        }
        return nil
    }
}

final class TalkTurnTests: XCTestCase {
    private var phone = Phone()

    override func setUp() { phone = Phone() }

    func testHushesOnlyTheRoomTalkedToUntilTheParentLetsGo() {
        phone.press("maya", 100)
        XCTAssertEqual(phone.hushed, "maya")
        (101 ... 160).forEach { phone.tick(TimeInterval($0)) }
        XCTAssertTrue(phone.isMicrophoneOn)
        XCTAssertEqual(phone.tries, [], "the other rooms play on, so nothing is touched")
        phone.letGo(160)
        XCTAssertNil(phone.hushed)
        XCTAssertNil(phone.turn.nurseryId)
    }

    func testAnotherRoomTakesOver() {
        phone.press("maya", 100)
        phone.press("leo", 101)
        XCTAssertEqual(phone.hushed, "leo")
        XCTAssertEqual(phone.turn.nurseryId, "leo")
    }

    func testNeverKeepsARoomSilentWhenThePageIsGone() {
        phone.press("maya", 100)
        (101 ... 166).forEach { phone.tick(TimeInterval($0)) }
        XCTAssertNil(phone.hushed)
        XCTAssertFalse(phone.isMicrophoneOn)
        phone.press("maya", 200)
        phone.tick(230)
        XCTAssertEqual(phone.hushed, "maya")
    }

    func testLeavingTheAppTurnsTheMicrophoneOff() {
        phone.press("maya", 100)
        phone.perform(phone.turn.cut(now: 103), 103)
        XCTAssertFalse(phone.isMicrophoneOn)
        XCTAssertNil(phone.hushed)
        XCTAssertEqual(phone.turn.cut(now: 104), [], "only once, so nothing else of the page is ended")
    }

    func testTakesTheSoundBackAfterEveryTalkThoughIOSSaysNothing() {
        phone.press("maya", 100)
        phone.letGo(110)
        (111 ... 140).forEach { phone.tick(TimeInterval($0)) }
        XCTAssertEqual(phone.tries, [110, 111, 113])
    }

    func testASoundThatStopsWithoutAWordIsBackInASecond() {
        phone.press("maya", 100)
        phone.letGo(110)
        phone.plays = false
        XCTAssertEqual(phone.soundBack(from: 111), 111)
    }

    /// iOS may take WebKit's microphone for a call, and never say that it ended.
    func testTheMicrophoneAsAnInterruptionCostsSecondsNotMinutes() {
        phone.press("maya", 100)
        phone.heldUntil = 103
        phone.interrupted(101)
        XCTAssertFalse(phone.isMicrophoneOn)
        XCTAssertNil(phone.hushed)
        XCTAssertEqual(phone.soundBack(from: 102), 103)
        XCTAssertNil(phone.warnedAt, "the warning is taken back with it")
    }

    func testAnInterruptionJustAfterTheTalkToo() {
        phone.press("maya", 100)
        phone.letGo(110)
        phone.heldUntil = 115
        phone.interrupted(112)
        XCTAssertEqual(phone.soundBack(from: 113), 115)
    }

    func testAnInterruptionJustAfterTheTalkThatLastsIsTriedForEveryFewSeconds() {
        phone.press("maya", 100)
        phone.letGo(110)
        (111 ... 114).forEach { phone.tick(TimeInterval($0)) }
        phone.heldUntil = 150
        phone.interrupted(114)
        XCTAssertLessThanOrEqual(phone.soundBack(from: 115) ?? .max, 155)
    }

    func testAnInterruptionBeforeTheAppHeardOfTheTalk() {
        phone.interrupted(99)
        phone.heldUntil = 102
        phone.press("maya", 100)
        XCTAssertFalse(phone.isMicrophoneOn, "nobody would turn it off later")
        XCTAssertNil(phone.hushed)
        XCTAssertEqual(phone.soundBack(from: 101), 102)
    }

    func testARealCallIsToldAndTriedEveryFewSeconds() {
        phone.press("maya", 100)
        phone.heldUntil = 190
        phone.interrupted(101)
        XCTAssertNil(phone.soundBack(from: 102, to: 189))
        XCTAssertNotNil(phone.warnedAt)
        let back = phone.soundBack(from: 190)
        XCTAssertLessThanOrEqual(back ?? .max, 195)
    }

    func testWarnsWhenTheSoundStaysAwayThoughNothingSeemsToHoldIt() {
        phone.press("maya", 100)
        phone.letGo(110)
        for second in 111 ... 125 {
            phone.plays = false
            phone.perform(phone.turn.look(isSoundBack: false, now: TimeInterval(second)).filter { $0 == .warn }, TimeInterval(second))
        }
        XCTAssertEqual(phone.warnedAt, 120)
    }

    func testACallLongAfterATalkWaitsForIOS() {
        phone.press("maya", 100)
        phone.letGo(110)
        (111 ... 200).forEach { phone.tick(TimeInterval($0)) }
        let tries = phone.tries
        phone.heldUntil = 1_000
        phone.interrupted(201)
        (202 ... 400).forEach { phone.tick(TimeInterval($0)) }
        XCTAssertEqual(phone.tries, tries)
    }
}

import XCTest
@testable import MonitorCore

final class SoundEvidenceTests: XCTestCase {
    /// RMS levels measured after Opus, in dBFS.
    private let quietRoom = -91.0
    private let quietRoomWithDTX = -95.0
    private let deadMicrophone = -112.0
    private let deadMicrophoneWithDTX = -106.0

    /// A nursery watched once a second, as the app does. Each look says how many
    /// bytes arrived in that second and how loud they decoded (nil: nothing was).
    private struct Night {
        var evidence = SoundEvidence()
        let timer = DropAlertTimer(threshold: 30)
        var received: UInt64 = 0
        var now: TimeInterval = 0
        var alarms: [TimeInterval] = []
        var clears: [TimeInterval] = []

        var healthy: Bool { evidence.isArriving(now: now) && evidence.isMicrophoneAlive(now: now) }

        mutating func run(_ seconds: Int, bytes: UInt64, dBFS: Double?) {
            for _ in 0 ..< seconds {
                now += 1
                received += bytes
                evidence.record(received: ["mic": received], level: dBFS.map { pow(10, $0 / 20) }, now: now)
                switch timer.update(healthy: healthy, now: now) {
                case .alarmStarted: alarms.append(now)
                case .alarmCleared: clears.append(now)
                case nil: break
                }
            }
        }
    }

    func testNothingIsProvenBeforeSoundArrives() {
        var night = Night()
        XCTAssertFalse(night.healthy)
        night.run(1, bytes: 0, dBFS: -40)
        XCTAssertFalse(night.healthy, "decoded sound without packets is made up")
        night.run(1, bytes: 5000, dBFS: nil)
        XCTAssertFalse(night.healthy, "packets that were never decoded")
        night.run(1, bytes: 5000, dBFS: quietRoom)
        XCTAssertTrue(night.healthy)
    }

    func testAlarmsWhenPacketsStopThoughDecodedAudioGoesOn() {
        var night = Night()
        night.run(60, bytes: 5000, dBFS: quietRoom)
        night.run(60, bytes: 0, dBFS: -40)
        XCTAssertEqual(night.alarms, [60 + 4 + 30])
    }

    func testAlarmsForADeadMicrophoneThatKeepsSending() {
        for (level, bytes) in [(deadMicrophone, UInt64(2700)), (deadMicrophoneWithDTX, 130)] {
            var night = Night()
            night.run(60, bytes: 5000, dBFS: quietRoom)
            night.run(60, bytes: bytes, dBFS: level)
            XCTAssertEqual(night.alarms, [60 + 11 + 30])
        }
    }

    func testAQuietRoomNeverAlarms() {
        for (level, bytes) in [(quietRoom, UInt64(5000)), (quietRoomWithDTX, 260)] {
            var night = Night()
            night.run(1, bytes: bytes, dBFS: level)
            XCTAssertTrue(night.healthy, "heard, so the alarm is armed")
            night.run(12 * 3600, bytes: bytes, dBFS: level)
            XCTAssertEqual(night.alarms, [])
        }
    }

    /// One live second in ten is enough: DTX decodes some seconds of a very
    /// quiet room below the floor.
    func testAQuietRoomMayDipBelowTheFloor() {
        var night = Night()
        night.run(1, bytes: 260, dBFS: quietRoomWithDTX)
        XCTAssertTrue(night.healthy, "heard, so the alarm is armed")
        for _ in 0 ..< 500 {
            night.run(9, bytes: 260, dBFS: deadMicrophone)
            night.run(1, bytes: 260, dBFS: quietRoomWithDTX)
        }
        XCTAssertEqual(night.alarms, [])
    }

    func testBriefHiccupsDoNotAlarm() {
        var night = Night()
        night.run(1, bytes: 5000, dBFS: quietRoom)
        XCTAssertTrue(night.healthy)
        for _ in 0 ..< 100 {
            night.run(25, bytes: 0, dBFS: nil)
            night.run(35, bytes: 5000, dBFS: quietRoom)
        }
        XCTAssertEqual(night.alarms, [])
    }

    func testMomentsOfSoundInALongLossDoNotHoldTheAlarmOff() {
        var night = Night()
        night.run(10, bytes: 5000, dBFS: quietRoom)
        for _ in 0 ..< 10 {
            night.run(27, bytes: 0, dBFS: nil)
            night.run(2, bytes: 5000, dBFS: quietRoom)
        }
        XCTAssertEqual(night.alarms.count, 1)
        XCTAssertLessThanOrEqual(night.alarms.first ?? .infinity, 10 + 90)
        XCTAssertEqual(night.clears, [])
    }

    func testClearsOnceSoundReturns() {
        var night = Night()
        night.run(10, bytes: 5000, dBFS: quietRoom)
        night.run(60, bytes: 0, dBFS: nil)
        night.run(5, bytes: 5000, dBFS: quietRoom)
        XCTAssertEqual(night.alarms.count, 1)
        XCTAssertEqual(night.clears, [71])
    }

    /// LiveKit rebuilds the stream after a reconnect, so its count starts over.
    /// The smaller number is not an arrival; what it grows by next is.
    func testANewStreamMustGrowBeforeItCounts() {
        var evidence = SoundEvidence()
        evidence.record(received: ["mic": 90000], level: 0.1, now: 0)
        XCTAssertTrue(evidence.isArriving(now: 3))
        evidence.record(received: ["mic": 500], level: 0.1, now: 10)
        XCTAssertFalse(evidence.isArriving(now: 10))
        evidence.record(received: ["mic": 501], level: 0.1, now: 11)
        XCTAssertTrue(evidence.isArriving(now: 11))
    }

    /// A stale track that drops out and returns with the count it left with
    /// delivers nothing, however the total moves.
    func testAReturningTrackIsNotNewSound() {
        var evidence = SoundEvidence()
        evidence.record(received: ["old": 9000, "new": 100], level: 0.1, now: 0)
        evidence.record(received: ["new": 100], level: 0.1, now: 10)
        evidence.record(received: ["old": 9000, "new": 100], level: 0.1, now: 20)
        XCTAssertFalse(evidence.isArriving(now: 20))
        evidence.record(received: ["old": 9000, "new": 101], level: 0.1, now: 21)
        XCTAssertTrue(evidence.isArriving(now: 21))
    }

    /// Another room, or the same one rejoined, can't live off the old proof.
    func testResetForgetsTheProof() {
        var night = Night()
        night.run(10, bytes: 5000, dBFS: quietRoom)
        night.evidence.reset()
        XCTAssertFalse(night.healthy)
        night.evidence.record(received: ["mic": 5000], level: pow(10, deadMicrophone / 20), now: night.now)
        XCTAssertTrue(night.evidence.isArriving(now: night.now))
        XCTAssertFalse(night.evidence.isMicrophoneAlive(now: night.now))
    }

    func testAMicrophoneIsOnlyCalledSilentOnceThatIsKnown() {
        var night = Night()
        night.run(5, bytes: 100, dBFS: deadMicrophone)
        XCTAssertFalse(night.evidence.isMicrophoneSilent(now: night.now), "too early to say")
        night.run(7, bytes: 100, dBFS: deadMicrophone)
        XCTAssertTrue(night.evidence.isMicrophoneSilent(now: night.now))
        night.run(1, bytes: 100, dBFS: quietRoom)
        XCTAssertFalse(night.evidence.isMicrophoneSilent(now: night.now))
        night.run(12, bytes: 100, dBFS: deadMicrophone)
        XCTAssertTrue(night.evidence.isMicrophoneSilent(now: night.now))
        // Nothing arriving is another fault.
        night.run(5, bytes: 0, dBFS: deadMicrophone)
        XCTAssertFalse(night.evidence.isMicrophoneSilent(now: night.now))
    }

    /// During a call sound still arrives, but nothing is decoded.
    func testAMicrophoneIsNotCalledSilentWhileNothingIsDecoded() {
        var night = Night()
        night.run(20, bytes: 100, dBFS: quietRoom)
        for _ in 0 ..< 60 {
            night.run(1, bytes: 100, dBFS: nil)
            XCTAssertFalse(night.evidence.isMicrophoneSilent(now: night.now))
        }
        // Afterwards it is judged afresh.
        night.run(5, bytes: 100, dBFS: deadMicrophone)
        XCTAssertFalse(night.evidence.isMicrophoneSilent(now: night.now))
        night.run(6, bytes: 100, dBFS: deadMicrophone)
        XCTAssertTrue(night.evidence.isMicrophoneSilent(now: night.now))
    }

    /// Each room has its own evidence and timer, so a live one can't stand in
    /// for a dead one, nor its recovery end the other's alarm.
    func testTwoRoomsAreJudgedApart() {
        var live = Night(), dead = Night()
        live.run(10, bytes: 100, dBFS: quietRoom)
        dead.run(10, bytes: 100, dBFS: quietRoom)
        live.run(60, bytes: 100, dBFS: quietRoom)
        dead.run(60, bytes: 0, dBFS: nil)
        XCTAssertTrue(live.alarms.isEmpty)
        XCTAssertEqual(dead.alarms.count, 1)
        live.run(40, bytes: 0, dBFS: nil)
        live.run(5, bytes: 100, dBFS: quietRoom)
        XCTAssertEqual(live.clears.count, 1)
        XCTAssertTrue(dead.clears.isEmpty)
        XCTAssertTrue(dead.timer.isAlerting)
    }
}

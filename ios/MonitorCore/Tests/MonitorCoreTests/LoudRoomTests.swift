import XCTest
@testable import MonitorCore

/// Sounds made here, second by second.
private struct Sound {
    static let rate = 16_000.0
    private var random = SystemRandomNumberGenerator()
    private var time = 0
    private var moments = SoundMoments()

    static func amplitude(_ level: Double) -> Double { pow(10, level / 20) }

    /// White noise at `noise` dB, and on top of it `tone`: its pitch, level and whether it sounds now.
    mutating func second(noise: Double = -65, pitch: Double = 0, level: Double = -20, on: (Double) -> Bool = { _ in false }) -> [SoundMoment] {
        for _ in 0 ..< 100 {
            let buffer = (0 ..< 160).map { _ -> Float in
                let at = Double(time) / Self.rate
                time += 1
                var value = Double.random(in: -1 ... 1, using: &random) * 1.732 * Self.amplitude(noise)
                if on(at.truncatingRemainder(dividingBy: 1)) {
                    if pitch > 0 {
                        // A voice: its pitch and what sounds along with it, wavering a little.
                        let turn = 2 * Double.pi * pitch * at + 3 * sin(2 * Double.pi * 5 * at)
                        for part in 1 ... 4 { value += sin(turn * Double(part)) / Double(part) * Self.amplitude(level) }
                    } else {
                        value += Double.random(in: -1 ... 1, using: &random) * 1.732 * Self.amplitude(level)
                    }
                }
                return Float(max(-1, min(1, value)))
            }
            buffer.withUnsafeBufferPointer { moments.hear($0, rate: Self.rate) }
        }
        return moments.take()
    }
}

final class LoudRoomTests: XCTestCase {
    private var sound = Sound()
    private var rule = LoudRule()

    override func setUp() {
        sound = Sound()
        rule = LoudRule()
    }

    /// The second at which the room got loud, if it did.
    private func loudAfter(_ seconds: Int, _ next: (inout Sound) -> [SoundMoment]) -> Int? {
        for second in 1 ... seconds {
            rule.hear(next(&sound))
            if rule.isLoud { return second }
        }
        return nil
    }

    private func settle(noise: Double = -65) { XCTAssertNil(loudAfter(20) { $0.second(noise: noise) }) }
    /// Out for most of a second, then a breath.
    private let breath: (Double) -> Bool = { $0 < 0.7 }

    func testCryingIsLoudAfterAboutTenSeconds() throws {
        settle()
        let after = try XCTUnwrap(loudAfter(20) { $0.second(pitch: 450, on: self.breath) })
        XCTAssertLessThanOrEqual(after, 12)
        XCTAssertGreaterThanOrEqual(after, 6)
    }

    func testCryingIsHeardOverWhiteNoise() {
        settle(noise: -38)
        XCTAssertNotNil(loudAfter(20) { $0.second(noise: -38, pitch: 450, level: -20, on: self.breath) })
    }

    func testAFewSecondsOfCryingAreNotLoud() {
        settle()
        XCTAssertNil(loudAfter(5) { $0.second(pitch: 450, on: self.breath) })
        XCTAssertNil(loudAfter(60) { $0.second() })
    }

    func testOneBangIsNotLoud() {
        settle()
        XCTAssertNil(loudAfter(1) { $0.second(level: -6, on: { $0 < 0.3 }) })
        XCTAssertNil(loudAfter(60) { $0.second() })
    }

    func testOtherNoiseIsLoudOnlyOnceItHasGoneOnForThirtySeconds() throws {
        settle()
        let after = try XCTUnwrap(loudAfter(60) { $0.second(on: self.breath) })
        XCTAssertGreaterThanOrEqual(after, 30)
        XCTAssertLessThanOrEqual(after, 33)
    }

    func testALowVoiceIsOtherNoise() throws {
        settle()
        let after = try XCTUnwrap(loudAfter(60) { $0.second(pitch: 120, on: self.breath) })
        XCTAssertGreaterThanOrEqual(after, 30)
    }

    func testAFanOrWhiteNoiseSwitchedOnBecomesTheBackground() {
        settle()
        XCTAssertNil(loudAfter(300) { $0.second(noise: -25) })
        XCTAssertNil(loudAfter(60) { $0.second() })
    }

    func testQuietSoundIsNeverLoud() {
        settle(noise: -80)
        XCTAssertNil(loudAfter(60) { $0.second(noise: -80, pitch: 450, level: -60, on: self.breath) })
    }

    func testIsOverSoonAfterTheCrying() throws {
        settle()
        XCTAssertNotNil(loudAfter(20) { $0.second(pitch: 450, on: self.breath) })
        for _ in 0 ..< 21 { rule.hear(sound.second()) }
        XCTAssertFalse(rule.isLoud)
    }

    func testMakesTenMomentsASecondAtAnyRateAndBufferSize() {
        for rate in [16_000.0, 44_100, 48_000] {
            for size in [160, 441, 480, 1024] {
                var moments = SoundMoments()
                for _ in 0 ..< Int(rate * 4) / size { [Float](repeating: 0.1, count: size).withUnsafeBufferPointer { moments.hear($0, rate: rate) } }
                XCTAssertEqual(moments.take().count, 40, accuracy: 1, "\(rate) in \(size)")
            }
        }
    }

    func testBrokenSamplesDoNoHarm() {
        var moments = SoundMoments()
        [Float](repeating: .nan, count: 48_000).withUnsafeBufferPointer { moments.hear($0, rate: 48_000) }
        XCTAssertTrue(moments.take().allSatisfy { $0.level.isFinite })
    }

    /// The place for another way of telling, such as Apple's.
    func testAnotherDetectorCanTakeThePlaceOfThePitch() {
        struct Never: CryDetector { func isCryLike(_: [Float], rate _: Double) -> Bool { false } }
        var moments = SoundMoments(detector: Never())
        let tone = (0 ..< 48_000).map { Float(sin(2 * Double.pi * 450 * Double($0) / 48_000)) * 0.3 }
        tone.withUnsafeBufferPointer { moments.hear($0, rate: 48_000) }
        XCTAssertFalse(moments.take().contains(where: \.isCryLike))
        var usual = SoundMoments()
        tone.withUnsafeBufferPointer { usual.hear($0, rate: 48_000) }
        XCTAssertTrue(usual.take().contains(where: \.isCryLike))
    }
}

final class LoudAlertsTests: XCTestCase {
    /// When it told the parent, looking once a second.
    private func told(until end: Int, loud: (Int) -> Bool) -> [Int: LoudAlerts.Alert] {
        var alerts = LoudAlerts()
        var told: [Int: LoudAlerts.Alert] = [:]
        for now in 0 ..< end { told[now] = alerts.look(isLoud: loud(now), now: TimeInterval(now)) }
        return told
    }

    func testTellsOnceAndOnceMoreAfterFiveMinutesThenNoMore() {
        XCTAssertEqual(told(until: 7200) { $0 >= 10 }, [10: .loud, 310: .stillLoud])
    }

    func testDoesNotRemindOfWhatIsOver() {
        XCTAssertEqual(told(until: 3600) { (10 ..< 100).contains($0) }, [10: .loud])
    }

    func testOnOffCryingIsOneSpell() {
        XCTAssertEqual(told(until: 3600) { $0 % 200 < 20 }, [0: .loud, 400: .stillLoud])
    }

    func testTellsAgainAfterFiveCalmMinutes() {
        XCTAssertEqual(told(until: 1000) { $0 < 20 || $0 >= 319 }, [0: .loud, 319: .loud, 619: .stillLoud])
        XCTAssertEqual(told(until: 330) { $0 < 20 || $0 >= 318 }, [0: .loud, 318: .stillLoud])
    }

    func testWording() {
        XCTAssertEqual(MonitorAlertText.loud(room: "Blue room", .loud), MonitorAlertText(title: "Blue room is loud", body: "Open RiseLight to look and listen."))
        XCTAssertEqual(MonitorAlertText.loud(room: nil, .loud).title, "The nursery is loud")
        XCTAssertEqual(MonitorAlertText.loud(room: "Blue room", .stillLoud).title, "Blue room is still loud")
    }
}

/// Lost sound comes first, always.
final class LoudWatchTests: XCTestCase {
    private let cry = (0 ..< 10).map { SoundMoment(level: $0 < 6 ? -20 : -65, isCryLike: $0 < 6) }
    private let calm = [SoundMoment](repeating: SoundMoment(level: -65, isCryLike: false), count: 10)
    private var watch = LoudWatch()

    override func setUp() { watch = LoudWatch() }

    private func look(_ moments: [SoundMoment], from: Int, to: Int, isHeard: Bool = true) -> [LoudAlerts.Alert] {
        (from ..< to).compactMap { watch.look(moments, isHeard: isHeard, now: TimeInterval($0)) }
    }

    func testALostRoomIsNeverLoud() {
        XCTAssertEqual(look(calm, from: 0, to: 20), [])
        // What WebRTC makes up when nothing arrives can sound like anything.
        XCTAssertEqual(look(cry, from: 20, to: 600, isHeard: false), [])
        XCTAssertFalse(watch.isLoud)
    }

    func testALoudRoomThatIsLostStopsBeingLoudAtOnce() {
        XCTAssertEqual(look(calm, from: 0, to: 20) + look(cry, from: 20, to: 40), [.loud])
        XCTAssertTrue(watch.isLoud)
        XCTAssertEqual(look([], from: 40, to: 41, isHeard: false), [])
        XCTAssertFalse(watch.isLoud)
        // And doesn't remind while it is lost.
        XCTAssertEqual(look(cry, from: 41, to: 400, isHeard: false), [])
    }

    func testGetsToKnowTheRoomAfreshAfterALoss() {
        XCTAssertEqual(look(calm, from: 0, to: 20) + look(cry, from: 20, to: 25), [])
        XCTAssertEqual(look([], from: 25, to: 60, isHeard: false), [])
        // The crying from before the loss no longer counts.
        XCTAssertEqual(look(cry, from: 60, to: 75), [])
        XCTAssertEqual(look(cry, from: 75, to: 80), [.loud])
    }

    func testAShortChangeOfConnectionForgetsNothing() {
        XCTAssertEqual(look(calm, from: 0, to: 20) + look(cry, from: 20, to: 25), [])
        XCTAssertEqual(look([], from: 25, to: 28, isHeard: false), [])
        XCTAssertEqual(look(cry, from: 28, to: 30), [.loud])
    }

    func testALossDoesNotMakeTheSameSpellNew() {
        XCTAssertEqual(look(calm, from: 0, to: 20) + look(cry, from: 20, to: 40), [.loud])
        XCTAssertEqual(look([], from: 40, to: 80, isHeard: false) + look(cry, from: 80, to: 120), [])
    }
}

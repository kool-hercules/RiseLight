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

    /// Noise without pauses as `SoundMoments` gives it, for tests of many minutes.
    private func steady(_ level: Double) -> [SoundMoment] {
        (0 ..< 10).map { _ in SoundMoment(level: level + Double.random(in: -1.5 ... 1.5), isCryLike: false) }
    }

    /// At which seconds it became loud.
    private func starts(_ seconds: Int, _ next: (inout Sound, Int) -> [SoundMoment]) -> [Int] {
        var starts: [Int] = []
        for second in 0 ..< seconds {
            let before = rule.isLoud
            rule.hear(next(&sound, second))
            if rule.isLoud, !before { starts.append(second) }
        }
        return starts
    }

    func testAFanOrWhiteNoiseSwitchedOnIsLoudOnceAndThenTheBackground() throws {
        for _ in 0 ..< 90 { rule.hear(steady(-65)) }
        let after = try XCTUnwrap(loudAfter(60) { _ in self.steady(-30) })
        XCTAssertGreaterThanOrEqual(after, 30)
        XCTAssertLessThanOrEqual(after, 33)
        XCTAssertEqual(rule.sound, .noise)
        for _ in 0 ..< 60 { rule.hear(steady(-30)) }
        XCTAssertNil(loudAfter(1800) { _ in self.steady(-30) })
    }

    func testAHeaterThatComesAndGoesIsLoudOnlyTheFirstTime() {
        XCTAssertEqual(starts(5400) { self.steady($1 % 1200 >= 900 ? -30 : -65) }.count, 1)
    }

    func testAFanThatWasOnBeforeListeningIsUsual() {
        XCTAssertNil(loudAfter(600) { _ in self.steady(-30) })
    }

    func testCryingAndNoiseWithPausesAreLoudFromTheStart() throws {
        let crying = try XCTUnwrap(loudAfter(30) { $0.second(pitch: 450, on: self.breath) })
        XCTAssertLessThanOrEqual(crying, 20)
        rule = LoudRule()
        XCTAssertLessThanOrEqual(try XCTUnwrap(loudAfter(60) { $0.second(on: self.breath) }), 45)
    }

    func testEvenCryingWithAShortBreathNowAndThenIsLoudForAsLongAsItLasts() throws {
        settle()
        // 0.2 s in every four seconds.
        let crying: (inout Sound, Int) -> [SoundMoment] = { sound, second in sound.second(pitch: 450, on: { second % 4 != 3 || $0 < 0.8 }) }
        XCTAssertEqual(starts(150, crying).count, 1)
        XCTAssertEqual(rule.sound, .crying)
    }

    func testCryingIsHeardOverAFanThatWasLoud() {
        settle()
        for _ in 0 ..< 70 { rule.hear(sound.second(noise: -38)) }
        XCTAssertFalse(rule.isLoud)
        XCTAssertNotNil(loudAfter(20) { $0.second(noise: -38, pitch: 450, level: -20, on: self.breath) })
        XCTAssertEqual(rule.sound, .crying)
    }

    /// Crying is also compared with the last few seconds, not only with the last minute.
    func testCryingIsHeardRightAfterALouderFanWentOff() throws {
        for _ in 0 ..< 90 { rule.hear(steady(-30)) }
        var second = 0
        // Two seconds of breath, three of crying, that the fan would have covered.
        let after = try XCTUnwrap(loudAfter(15) { _ in
            defer { second += 1 }
            return second % 5 < 2 ? self.steady(-65) : [SoundMoment](repeating: SoundMoment(level: -35, isCryLike: true), count: 10)
        })
        XCTAssertLessThanOrEqual(after, 12)
        XCTAssertEqual(rule.sound, .crying)
    }

    /// The louder steady noise is usual for two hours, but only hides steady noise.
    func testNoiseWithPausesIsLoudAlsoAfterALouderSteadyNoise() throws {
        for _ in 0 ..< 90 { rule.hear(steady(-30)) }
        for _ in 0 ..< 90 { rule.hear(steady(-65)) }
        let after = try XCTUnwrap(loudAfter(60) { $0.second(level: -35, on: self.breath) })
        XCTAssertGreaterThanOrEqual(after, 30)
        XCTAssertEqual(rule.sound, .noise)
    }

    func testKnowsAfterABreakWhatIsUsualButNotWhatWasJustHeard() throws {
        for _ in 0 ..< 200 { rule.hear(steady(-30)) }
        rule.forgetRecent()
        XCTAssertNil(loudAfter(300) { _ in self.steady(-30) })
        rule = LoudRule()
        for _ in 0 ..< 200 { rule.hear(steady(-65)) }
        rule.forgetRecent()
        // It was switched on meanwhile.
        XCTAssertLessThanOrEqual(try XCTUnwrap(loudAfter(60) { _ in self.steady(-30) }), 42)
    }

    /// Only a pitch a baby cries at counts as crying, however clear another one is.
    func testAClearPitchThatIsTooLowOrTooHighIsNoCry() {
        for (pitch, cries) in [(100.0, false), (150, false), (200, false), (300, true), (450, true), (700, true), (950, false)] {
            let tone = (0 ..< 800).map { index -> Float in Float(sin(2 * Double.pi * pitch * Double(index) / 8000)) * 0.3 }
            XCTAssertEqual(PitchDetector().isCryLike(tone, rate: 8000), cries, "\(pitch) Hz")
        }
        var random = SystemRandomNumberGenerator()
        let hiss = (0 ..< 800).map { _ in Float.random(in: -0.3 ... 0.3, using: &random) }
        XCTAssertFalse(PitchDetector().isCryLike(hiss, rate: 8000))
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
    private func told(until end: Int, _ sound: (Int) -> LoudRule.Sound?) -> [Int: LoudAlerts.Alert] {
        var alerts = LoudAlerts()
        var told: [Int: LoudAlerts.Alert] = [:]
        for now in 0 ..< end { told[now] = alerts.look(sound(now), now: TimeInterval(now)) }
        return told
    }

    func testNoiseIsToldOnceAndOnceMoreAfterFiveMinutesThenNoMore() {
        XCTAssertEqual(told(until: 7200) { $0 >= 10 ? .noise : nil }, [10: .loud, 310: .stillLoud])
    }

    func testCryingThatNeverStopsIsToldAgainEveryHalfHour() {
        XCTAssertEqual(told(until: 4000) { $0 >= 10 ? .crying : nil }, [10: .loud, 310: .stillLoud, 2110: .stillLoud, 3910: .stillLoud])
    }

    func testDoesNotRemindOfWhatIsOver() {
        XCTAssertEqual(told(until: 3600) { (10 ..< 100).contains($0) ? .crying : nil }, [10: .loud])
    }

    func testOnOffCryingIsOneSpell() {
        XCTAssertEqual(told(until: 1800) { $0 % 200 < 20 ? .crying : nil }, [0: .loud, 400: .stillLoud])
    }

    func testTellsAgainAfterFiveCalmMinutes() {
        for sound in [LoudRule.Sound.crying, .noise] {
            XCTAssertEqual(told(until: 1000) { $0 < 20 || $0 >= 319 ? sound : nil }, [0: .loud, 319: .loud, 619: .stillLoud])
            XCTAssertEqual(told(until: 330) { $0 < 20 || $0 >= 318 ? sound : nil }, [0: .loud, 318: .stillLoud])
        }
    }

    func testCryingIsToldWhateverNoiseWasToldBefore() {
        // Seen in the simulator: 400 s of noise used up both alerts.
        XCTAssertEqual(told(until: 600) { $0 < 400 ? .noise : $0 >= 420 ? .crying : nil }, [0: .loud, 300: .stillLoud, 420: .loud])
        // Noise all night, and crying now and then.
        let night = told(until: 28_800) { $0 % 3600 >= 3000 && $0 % 3600 < 3060 ? .crying : .noise }
        for hour in 0 ..< 8 { XCTAssertEqual(night[hour * 3600 + 3000], .loud, "hour \(hour)") }
        XCTAssertEqual(night.count, 10)
    }

    func testOtherNoiseDoesNotUseUpTheReminderOfCrying() {
        XCTAssertEqual(told(until: 2000) { $0 < 60 ? nil : $0 < 120 || $0 >= 390 ? .crying : .noise }, [60: .loud, 360: .stillLoud, 420: .stillLoud])
    }

    func testCryingRightAfterAnAlertWaitsAMinuteButIsNotLost() {
        XCTAssertEqual(told(until: 300) { $0 < 10 ? .noise : .crying }, [0: .loud, 60: .loud])
    }

    func testCryingThatAlsoCountsAsNoiseIsNotToldTwice() {
        XCTAssertEqual(told(until: 1700) { $0 % 2 == 0 ? .crying : .noise }, [0: .loud, 300: .stillLoud])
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
    private let fan = [SoundMoment](repeating: SoundMoment(level: -30, isCryLike: false), count: 10)
    private var watch = LoudWatch()
    private var now = 0

    override func setUp() {
        watch = LoudWatch()
        now = 0
    }

    private static func room(present: Bool = true, lost: Bool = false, call: Bool = false, shown: Bool = false, covered: Bool = false) -> LoudWatch.Room {
        LoudWatch.Room(isPresent: present, isLost: lost, isInCall: call, isShown: shown, isCovered: covered)
    }

    /// The next `seconds`, and after how many of them it told what.
    private func look(_ moments: [SoundMoment], _ seconds: Int, _ room: LoudWatch.Room = room()) -> [Int: LoudAlerts.Alert] {
        var told: [Int: LoudAlerts.Alert] = [:]
        for second in 0 ..< seconds {
            told[second] = watch.look(moments, in: room, now: TimeInterval(now))
            now += 1
        }
        return told
    }

    private let hiss = [SoundMoment](repeating: SoundMoment(level: -72, isCryLike: false), count: 10)
    /// A hum with the pitch of a cry, without pauses.
    private let hum = [SoundMoment](repeating: SoundMoment(level: -40, isCryLike: true), count: 10)

    /// The hiss that an iPad sends while a parent talks is no news of the room.
    func testCryingThatBeginsDuringATalkIsToldSecondsAfterIt() {
        for talk in [7, 15, 30, 60] {
            setUp()
            XCTAssertEqual(look(calm, 60), [:])
            XCTAssertEqual(look(hiss, talk, Self.room(covered: true)), [:])
            XCTAssertEqual(look(cry, 20), [5: .loud], "after \(talk) s")
        }
    }

    func testASteadyHumIsNotToldAsCryingAfterATalk() {
        for talk in [7, 15, 30, 60] {
            setUp()
            XCTAssertEqual(look(hum, 90), [:])
            XCTAssertEqual(look(hiss, talk, Self.room(covered: true)), [:])
            XCTAssertEqual(look(hum, 120), [:], "after \(talk) s")
        }
    }

    func testNothingIsToldDuringATalk() {
        XCTAssertEqual(look(calm, 20), [:])
        XCTAssertEqual(look(cry, 20).count, 1)
        XCTAssertEqual(look(cry, 60, Self.room(covered: true)), [:])
        XCTAssertFalse(watch.isLoud)
    }

    /// What WebRTC makes up when nothing arrives can sound like anything.
    func testARoomThatIsLostOrGoneOrInACallIsNeverLoud() {
        for room in [Self.room(present: false), Self.room(lost: true), Self.room(call: true)] {
            setUp()
            XCTAssertEqual(look(calm, 20), [:])
            XCTAssertEqual(look(cry, 20).count, 1)
            XCTAssertTrue(watch.isLoud)
            XCTAssertEqual(look(cry, 1, room), [:])
            XCTAssertFalse(watch.isLoud, "at once")
            XCTAssertEqual(look(cry, 600, room), [:])
            XCTAssertFalse(watch.isLoud)
        }
    }

    func testGetsToKnowTheRoomAfreshAfterALoss() {
        XCTAssertEqual(look(calm, 20).count + look(cry, 5).count, 0)
        XCTAssertEqual(look([], 35, Self.room(lost: true)), [:])
        // The crying from before the loss no longer counts.
        XCTAssertEqual(look(cry, 15), [:])
        XCTAssertEqual(look(cry, 5).values.map { $0 }, [.loud])
    }

    func testAShortChangeOfConnectionForgetsNothing() {
        XCTAssertEqual(look(calm, 20).count + look(cry, 5).count, 0)
        XCTAssertEqual(look([], 3, Self.room(present: false)), [:])
        XCTAssertEqual(look(cry, 2).count, 1)
        // Nor what was told.
        XCTAssertEqual(look([], 5, Self.room(present: false)).count + look(cry, 60).count, 0)
    }

    func testIsToldAgainIfItIsStillLoudAfterALoss() {
        XCTAssertEqual(look(calm, 20).count + look(cry, 20).count, 1)
        XCTAssertEqual(look([], 40, Self.room(lost: true)), [:])
        let told = look(cry, 40)
        XCTAssertEqual(told.values.map { $0 }, [.loud])
        XCTAssertLessThanOrEqual(told.keys.first ?? 99, 20)
    }

    func testAFanIsNotToldAgainAfterALossOrACall() {
        XCTAssertEqual(look(calm, 90), [:])
        XCTAssertEqual(look(fan, 200).count, 1)
        for room in [Self.room(lost: true), Self.room(call: true)] {
            XCTAssertEqual(look([], 60, room), [:])
            XCTAssertEqual(look(fan, 300), [:])
        }
    }

    func testTheOpenAppUsesUpNoAlert() {
        XCTAssertEqual(look(calm, 20), [:])
        XCTAssertEqual(look(cry, 900, Self.room(shown: true)), [:])
        XCTAssertTrue(watch.isLoud)
        // The phone is locked while the baby cries.
        XCTAssertEqual(look(cry, 60), [0: .loud])
        // The parent looks, which takes the notification down, and locks it again.
        XCTAssertEqual(look(cry, 5, Self.room(shown: true)), [:])
        XCTAssertEqual(look(cry, 60), [0: .loud])
        // And once more, when it is over.
        XCTAssertEqual(look(calm, 60, Self.room(shown: true)), [:])
        XCTAssertEqual(look(calm, 60), [:])
    }
    func testOpeningAndLeavingTheAppOrLosingTheSoundNeverBringsAlertsCloserThanAMinute() {
        for away in [Self.room(shown: true), Self.room(lost: true)] {
            setUp()
            XCTAssertEqual(look(calm, 20), [:])
            var told: [Int] = []
            for _ in 0 ..< 30 {
                let from = now
                told += look(cry, 18).keys.map { from + $0 }
                XCTAssertEqual(look(cry, 2, away), [:])
            }
            told.sort()
            XCTAssertGreaterThanOrEqual(told.count, 5)
            XCTAssertLessThanOrEqual(told.count, 10)
            for (one, next) in zip(told, told.dropFirst()) { XCTAssertGreaterThanOrEqual(next - one, 60) }
        }
    }
}

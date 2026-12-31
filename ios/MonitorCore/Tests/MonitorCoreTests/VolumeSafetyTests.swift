import XCTest
@testable import MonitorCore

/// The parent's volume changes what is heard, never what is noticed: a night
/// goes through the app's own meter at each volume, and every check has to say the same.
final class VolumeSafetyTests: XCTestCase {
    private static let rate = 16_000.0

    private struct Second: Equatable {
        var level: Double?
        var peak: Double?
        var moments: [SoundMoment]
        var loud: LoudRule.Sound?
        var arriving: Bool
        var alive: Bool
        var silent: Bool
        var alert: DropAlertTimer.Event?
        var ringDue: Bool
    }

    private enum Part { case quiet, crying, noise, zeros, gone }
    /// Quiet, crying, quiet, a loud noise, a dead microphone, quiet, and then nothing at all.
    private static let parts: [(Part, Int)] = [(.quiet, 20), (.crying, 20), (.quiet, 30), (.noise, 50), (.quiet, 20), (.zeros, 50), (.quiet, 20), (.gone, 150), (.crying, 20)]
    private static let night: [Part] = parts.flatMap { Array(repeating: $0.0, count: $0.1) }

    private func watch(boost: Double, ceiling: Double = BoostGuard.fullCeiling, changing: Bool = false) -> (seconds: [Second], gains: [Double]) {
        var meter = RoomMeter()
        var evidence = SoundEvidence()
        var rule = LoudRule()
        let drop = DropAlertTimer(threshold: 30)
        var loss = SoundLoss()
        drop.arm()
        loss.begin(now: 0)
        meter.setListensForLoud(true)
        _ = meter.setBoost(boost, ceiling: ceiling)
        var seconds: [Second] = []
        var gains: [Double] = []
        var bytes: UInt64 = 0
        var noise: UInt64 = 1
        for (second, part) in Self.night.enumerated() {
            if changing { _ = meter.setBoost(second % 2 == 0 ? 1 : 10, ceiling: ceiling) }
            for buffer in 0 ..< 100 where part != .gone {
                let samples = (0 ..< 160).map { index -> Float in
                    if part == .zeros { return 0 }
                    let at = Double(second) + Double(buffer * 160 + index) / Self.rate
                    // The same noise every time.
                    noise = noise &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
                    let random = Double(noise >> 33) / Double(1 << 30) - 1
                    var value = random * 0.0005
                    if part == .noise, buffer < 70 { value += random * 0.3 }
                    if part == .crying, buffer < 70 {
                        for harmonic in 1 ... 4 { value += 0.2 * sin(2 * Double.pi * 450 * at * Double(harmonic)) / Double(harmonic) }
                    }
                    return Float(value)
                }
                _ = meter.hear(
                    peak: Double(samples.map(abs).max()!), energy: samples.reduce(0) { $0 + Double($1 * $1) }, samples: samples.count,
                    now: Double(second) + Double(buffer) / 100
                ) { moments in samples.withUnsafeBufferPointer { moments.hear($0, rate: Self.rate) } }
                gains.append(meter.gain)
            }
            if part != .gone { bytes += 4_000 }
            let now = Double(second) + 1
            let peak = meter.currentPeak(now: now)
            let level = meter.takeLevel()
            let moments = meter.takeMoments()
            evidence.record(received: ["sound": bytes], level: level, now: now)
            rule.hear(moments)
            let heard = evidence.isArriving(now: now) && evidence.isMicrophoneAlive(now: now)
            loss.look(sound: heard ? evidence.lastLiveSound : nil, now: now)
            seconds.append(Second(
                level: level, peak: peak, moments: moments, loud: rule.sound,
                arriving: evidence.isArriving(now: now), alive: evidence.isMicrophoneAlive(now: now), silent: evidence.isMicrophoneSilent(now: now),
                alert: drop.update(healthy: heard, now: now), ringDue: loss.isRingDue(now: now)
            ))
        }
        return (seconds, gains)
    }

    func testEveryCheckSaysTheSameAtTheLowestAndTheHighestVolume() {
        let lowest = watch(boost: 1)
        let highest = watch(boost: 10)
        XCTAssertEqual(lowest.seconds, highest.seconds)
        XCTAssertEqual(lowest.seconds, watch(boost: 10, ceiling: RoomBoosts.ceiling(engines: 2)).seconds)
        XCTAssertEqual(lowest.seconds, watch(boost: 1, changing: true).seconds)

        // The volumes did differ, and the night had everything in it.
        XCTAssertEqual(Set(lowest.gains), [1])
        XCTAssertEqual(highest.gains.max(), 10)
        XCTAssertLessThan(highest.gains.min()!, 5)
        XCTAssertTrue(lowest.seconds.contains { $0.loud == .crying })
        XCTAssertTrue(lowest.seconds.contains { $0.loud == .noise })
        XCTAssertTrue(lowest.seconds.contains(where: \.silent))
        XCTAssertTrue(lowest.seconds.contains(where: \.ringDue))
        XCTAssertEqual(lowest.seconds.compactMap(\.alert), [.alarmStarted, .alarmCleared, .alarmStarted, .alarmCleared])
    }

    func testTheLowestVolumeIsStillAsLoudAsItWasSent() {
        var meter = RoomMeter()
        for value in [1, 0, -5, Double.nan] {
            _ = meter.setBoost(value, ceiling: RoomBoosts.ceiling(engines: 2))
            XCTAssertEqual(meter.gain, 1)
        }
    }

    func testTheVolumeOutlivesAConnection() {
        var meter = RoomMeter()
        XCTAssertTrue(meter.setBoost(10, ceiling: 0.9))
        XCTAssertFalse(meter.setBoost(10, ceiling: 0.9))
        XCTAssertTrue(meter.hear(peak: 0.5, energy: 1, samples: 1, now: 1) { _ in })
        XCTAssertEqual(meter.gain, 1.8, accuracy: 1e-9)
        meter.reset()
        XCTAssertEqual(meter.gain, 10)
    }
}

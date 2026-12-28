import XCTest
@testable import MonitorCore

final class LossCauseTests: XCTestCase {
    /// A room on LiveKit, watched once a second with the app's own parts, like
    /// `RoomMonitor`, including the rejoins that start the evidence afresh.
    private struct Night {
        var now: TimeInterval = 0
        var evidence = SoundEvidence()
        let timer = DropAlertTimer(threshold: 30)
        var arrivalRestarts = PlayoutRestartPolicy(grace: 7, interval: 20, maximumInterval: 120)
        var playoutRestarts = PlayoutRestartPolicy()
        var received: UInt64 = 0
        var lastHeard: TimeInterval = 0
        var missingSince: TimeInterval?
        var networkGoneSince: TimeInterval?
        var causes: [LossCause] = []
        var alarms: [TimeInterval] = []

        /// `level` in dBFS, nil if nothing is decoded.
        mutating func run(
            _ seconds: Int, bytes: UInt64 = 5000, level: Double? = -91, playing: Bool = true, inRoom: Bool = true,
            published: Bool = true, subscribed: Bool = true, muted: Bool = false, cutOff: Bool = false,
            connected: Bool = true, network: Bool = true
        ) {
            for _ in 0 ..< seconds {
                now += 1
                networkGoneSince = network ? nil : networkGoneSince ?? now
                let isConnected = connected && network
                if isConnected, inRoom {
                    received += bytes
                    evidence.record(received: ["mic": received], level: level.map { pow(10, $0 / 20) }, now: now)
                }
                missingSince = isConnected && !(inRoom && published) ? missingSince ?? now : nil
                let snapshot = isConnected && inRoom ? ListeningSnapshot(
                    connected: true, microphonePublished: published, microphoneSubscribed: subscribed, microphoneMuted: muted,
                    soundArriving: evidence.isArriving(now: now), microphoneAlive: evidence.isMicrophoneAlive(now: now),
                    playoutRunning: playing, interrupted: false
                ) : nil
                let heard = snapshot?.isHearingNursery ?? false
                if heard { lastHeard = now }
                if timer.update(healthy: heard, now: now) == .alarmStarted {
                    alarms.append(now)
                    causes.append(.of(
                        networkGoneFor: networkGoneSince.map { now - $0 }, soundGoneFor: now - lastHeard,
                        missingFor: missingSince.map { now - $0 }, nurseryCutOff: cutOff,
                        evidence: evidence, snapshot: snapshot, now: now
                    ))
                }
                let expected = isConnected && inRoom && subscribed && !muted
                let playout = playoutRestarts.update(expected: expected, running: playing, now: now)
                let arrival = arrivalRestarts.update(expected: expected && !cutOff, running: evidence.isArriving(now: now), now: now)
                if playout || arrival {
                    evidence.reset()
                    received = 0
                }
            }
        }
    }

    private func night(_ then: (inout Night) -> Void) -> [LossCause] {
        var night = Night()
        night.run(90)
        XCTAssertEqual(night.causes, [])
        then(&night)
        return night.causes
    }

    /// The sound keeps arriving, but this phone no longer decodes it.
    func testThisPhonesStoppedAudioEngineIsNotTheNursery() {
        XCTAssertEqual(night { $0.run(60, level: nil, playing: false) }, [.unclear])
        // Even if the engine runs again by the time of the alarm.
        XCTAssertEqual(night { $0.run(38, level: nil, playing: false); $0.run(10, level: nil) }, [.unclear])
    }

    func testADeadMicrophoneIsTheNursery() {
        XCTAssertEqual(night { $0.run(60, level: -112) }, [.nursery])
    }

    func testNothingArrivingIsTheNurseryOnlyIfTheServerSaysSo() {
        XCTAssertEqual(night { $0.run(60, bytes: 0, level: -40) }, [.unclear])
        XCTAssertEqual(night { $0.run(60, bytes: 0, level: -40, cutOff: true) }, [.nursery])
    }

    func testReceptionThatComesAndGoesIsNotTheNursery() {
        XCTAssertEqual(night { night in
            for _ in 0 ..< 12 {
                night.run(9, bytes: 0, level: -40)
                night.run(1)
            }
        }, [.unclear])
    }

    /// The rejoin has backed off by then, so the phone has long been connected.
    func testASecondLossOfReceptionIsNotTheNursery() {
        for first in [80, 150] {
            XCTAssertEqual(night { night in
                night.run(first, bytes: 0, level: -40)
                night.run(45)
                night.run(60, bytes: 0, level: -40)
            }, [.unclear, .unclear], "after \(first) s")
        }
    }

    func testOnlyANetworkGoneAsLongAsTheSoundIsThePhone() {
        XCTAssertEqual(night { $0.run(60, network: false) }, [.phone])
        // iOS says so a little later.
        XCTAssertEqual(night { $0.run(4, bytes: 0, level: -40); $0.run(60, network: false) }, [.phone])
        // The iPad stopped, and the network goes just as the alarm comes.
        for before in [15, 25, 32] {
            XCTAssertEqual(night { $0.run(before, bytes: 0, level: -40); $0.run(30, network: false) }, [.unclear], "\(before) s")
        }
        // Gone for a moment, as from Wi-Fi to cellular, and still connecting.
        XCTAssertEqual(night { night in
            night.run(28, bytes: 0, level: -40)
            night.run(2, network: false)
            night.run(20, connected: false)
        }, [.unclear])
    }

    /// The iPad's sound comes and goes, so it was heard only a moment before the
    /// network went.
    func testANetworkThatHasJustGoneIsNotThePhone() {
        var alarm = Night()
        let comeAndGo = { (night: inout Night) in
            night.run(9, bytes: 0, level: -40)
            night.run(1)
        }
        alarm.run(90)
        while alarm.alarms.isEmpty { comeAndGo(&alarm) }
        let at = Int(alarm.alarms[0]) - 90
        for gone in 1 ... 4 {
            XCTAssertEqual(night { night in
                for second in 1 ... at {
                    let isSound = second % 10 == 0
                    night.run(1, bytes: isSound ? 5000 : 0, level: isSound ? -91 : -40, network: second <= at - gone)
                }
            }, [.unclear], "\(gone) s")
        }
    }

    func testANurseryThatIsGoneOrMuted() {
        XCTAssertEqual(night { $0.run(60, inRoom: false) }, [.nursery])
        XCTAssertEqual(night { $0.run(60, bytes: 0, level: nil, published: false, subscribed: false) }, [.nursery])
        XCTAssertEqual(night { $0.run(60, bytes: 0, level: nil, muted: true) }, [.nursery])
        XCTAssertEqual(night { $0.run(60, bytes: 0, level: nil, subscribed: false) }, [.unclear])
    }

    /// The phone has moved from the home Wi-Fi to LiveKit, and the iPad isn't there yet.
    func testBlamesNobodyWhileMovingOrJustMoved() {
        XCTAssertEqual(night { $0.run(60, connected: false) }, [.unclear])
        XCTAssertEqual(night { $0.run(22, connected: false); $0.run(30, inRoom: false) }, [.unclear])
        XCTAssertEqual(night { $0.run(22, connected: false); $0.run(30, bytes: 0, level: nil, published: false, subscribed: false) }, [.unclear])
        XCTAssertEqual(night { $0.run(10, connected: false); $0.run(50, inRoom: false) }, [.nursery])
    }
}

import XCTest
@testable import MonitorCore

final class DropAlertTimerTests: XCTestCase {
    func testStaysQuietWhileHealthy() {
        let timer = DropAlertTimer(threshold: 30)
        for second in 0 ... 120 {
            XCTAssertNil(timer.update(healthy: true, now: TimeInterval(second)))
        }
        XCTAssertFalse(timer.isAlerting)
    }

    func testNeverAlarmsForANurseryThatWasNeverOn() {
        let timer = DropAlertTimer(threshold: 30)
        for second in 0 ... 600 {
            XCTAssertNil(timer.update(healthy: false, now: TimeInterval(second)))
        }
        XCTAssertFalse(timer.isArmed)
        XCTAssertFalse(timer.isAlerting)
    }

    func testStartsOnlyAfterThirtyUnbrokenSeconds() {
        let timer = DropAlertTimer(threshold: 30)
        timer.update(healthy: true, now: 90)
        XCTAssertNil(timer.update(healthy: false, now: 100))
        XCTAssertNil(timer.update(healthy: false, now: 129.9))
        XCTAssertEqual(timer.update(healthy: false, now: 130), .alarmStarted)
        XCTAssertTrue(timer.isAlerting)
        // Only once per drop.
        XCTAssertNil(timer.update(healthy: false, now: 131))
        XCTAssertNil(timer.update(healthy: false, now: 500))
    }

    /// Background sound off: the nursery was playing, the app was left, and the
    /// nursery was gone by the time it was opened again.
    func testStaysArmedAcrossSuspendAndResume() {
        let timer = DropAlertTimer(threshold: 30)
        timer.update(healthy: true, now: 0)
        timer.restart() // suspend
        timer.restart() // resume
        XCTAssertTrue(timer.isArmed)
        XCTAssertNil(timer.update(healthy: false, now: 3600), "a full 30s to reconnect first")
        XCTAssertNil(timer.update(healthy: false, now: 3629))
        XCTAssertEqual(timer.update(healthy: false, now: 3630), .alarmStarted)
    }

    func testRestartingDoesNotArmForANurseryThatWasNeverOn() {
        let timer = DropAlertTimer(threshold: 30)
        timer.restart()
        XCTAssertNil(timer.update(healthy: false, now: 0))
        XCTAssertNil(timer.update(healthy: false, now: 600))
    }

    func testRestartingWhileAlarmingCountsAgain() {
        let timer = DropAlertTimer(threshold: 30)
        timer.arm()
        timer.update(healthy: false, now: 0)
        XCTAssertEqual(timer.update(healthy: false, now: 30), .alarmStarted)
        timer.restart()
        XCTAssertFalse(timer.isAlerting)
        XCTAssertNil(timer.update(healthy: false, now: 40))
        XCTAssertEqual(timer.update(healthy: false, now: 70), .alarmStarted)
    }

    func testABriefRecoveryRestartsTheCountdown() {
        let timer = DropAlertTimer(threshold: 30)
        timer.update(healthy: true, now: 0)
        timer.update(healthy: false, now: 0)
        timer.update(healthy: true, now: 10)
        XCTAssertNil(timer.update(healthy: false, now: 11))
        XCTAssertNil(timer.update(healthy: false, now: 40))
        XCTAssertEqual(timer.update(healthy: false, now: 41), .alarmStarted)
    }

    /// Runs `lost` seconds without and `heard` seconds with sound, over and over.
    private func alternate(lost: Int, heard: Int, for seconds: Int) -> [(at: Int, event: DropAlertTimer.Event)] {
        let timer = DropAlertTimer()
        timer.update(healthy: true, now: 0)
        return (1 ... seconds).compactMap { second in
            timer.update(healthy: (second - 1) % (lost + heard) >= lost, now: TimeInterval(second)).map { (second, $0) }
        }
    }

    func testSoundThatIsMostlyLostAlarmsAndGoesOnThroughMomentsOfIt() {
        for (lost, heard) in [(27, 2), (25, 5), (10, 5), (5, 3)] {
            let events = alternate(lost: lost, heard: heard, for: 600)
            XCTAssertEqual(events.map(\.event), [.alarmStarted], "\(lost) s lost, \(heard) s heard")
            XCTAssertLessThanOrEqual(events.first?.at ?? .max, 91, "\(lost) s lost, \(heard) s heard")
        }
    }

    func testOrdinaryGapsNeverAddUpToAnAlarm() {
        for (lost, heard) in [(20, 40), (10, 12), (2, 3), (1, 1)] {
            XCTAssertTrue(alternate(lost: lost, heard: heard, for: 3600).isEmpty, "\(lost) s lost, \(heard) s heard")
        }
    }

    /// Leaving the app (Background sound off) and coming back starts afresh.
    func testRestartingForgetsOldGaps() {
        let timer = DropAlertTimer()
        timer.update(healthy: true, now: 0)
        for (start, end) in [(0.0, 25.0), (26, 46)] {
            XCTAssertNil(timer.update(healthy: false, now: start))
            XCTAssertNil(timer.update(healthy: true, now: end))
        }
        timer.restart()
        XCTAssertNil(timer.update(healthy: false, now: 47))
        XCTAssertNil(timer.update(healthy: false, now: 76))
        XCTAssertEqual(timer.update(healthy: false, now: 77), .alarmStarted)
    }

    /// A gap from long ago neither adds to the count nor takes from it.
    func testGapsOutsideTheWindowDoNotCount() {
        let timer = DropAlertTimer()
        timer.update(healthy: true, now: 0)
        for (start, end) in [(0.0, 20.0), (500, 525)] {
            XCTAssertNil(timer.update(healthy: false, now: start))
            XCTAssertNil(timer.update(healthy: true, now: end))
        }
        XCTAssertNil(timer.update(healthy: false, now: 530))
        XCTAssertNil(timer.update(healthy: false, now: 550))
        XCTAssertEqual(timer.update(healthy: false, now: 551), .alarmStarted, "25 s and 21 s lost")
    }

    func testAnAlarmForBrokenSoundClearsOnceItIsSteady() {
        let timer = DropAlertTimer()
        timer.update(healthy: true, now: 0)
        for start in [0.0, 28] {
            timer.update(healthy: false, now: start)
            timer.update(healthy: true, now: start + 27)
        }
        XCTAssertEqual(timer.update(healthy: false, now: 56), .alarmStarted)
        XCTAssertNil(timer.update(healthy: true, now: 60))
        XCTAssertNil(timer.update(healthy: true, now: 69))
        XCTAssertEqual(timer.update(healthy: true, now: 70), .alarmCleared)
        // Over and done with: the next hiccup doesn't count the old ones.
        XCTAssertNil(timer.update(healthy: false, now: 71))
        XCTAssertNil(timer.update(healthy: false, now: 90))
    }

    /// Sound after a long outage ends the alarm at once. If it breaks off again
    /// right away the outage isn't over; once steady, a hiccup is a hiccup.
    func testAfterALongOutage() {
        for (hiccupAt, expected) in [(103.0, DropAlertTimer.Event?.some(.alarmStarted)), (111, nil)] {
            let timer = DropAlertTimer()
            timer.update(healthy: true, now: 0)
            timer.update(healthy: false, now: 0)
            XCTAssertEqual(timer.update(healthy: false, now: 30), .alarmStarted)
            for second in stride(from: 100.0, to: hiccupAt, by: 1) {
                XCTAssertEqual(timer.update(healthy: true, now: second), second == 100 ? .alarmCleared : nil)
            }
            XCTAssertEqual(timer.update(healthy: false, now: hiccupAt), expected)
        }
    }

    func testClearsWhenTheNurseryReturnsAndReArmsForTheNextDrop() {
        let timer = DropAlertTimer(threshold: 30)
        timer.update(healthy: true, now: 0)
        timer.update(healthy: false, now: 0)
        XCTAssertEqual(timer.update(healthy: false, now: 30), .alarmStarted)
        XCTAssertEqual(timer.update(healthy: true, now: 45), .alarmCleared)
        XCTAssertFalse(timer.isAlerting)
        XCTAssertNil(timer.update(healthy: true, now: 46))

        XCTAssertNil(timer.update(healthy: false, now: 100))
        XCTAssertNil(timer.update(healthy: false, now: 129))
        XCTAssertEqual(timer.update(healthy: false, now: 130), .alarmStarted)
    }

    func testResetForgetsADropInProgressAndDisarms() {
        let timer = DropAlertTimer(threshold: 30)
        timer.update(healthy: true, now: 0)
        timer.update(healthy: false, now: 0)
        timer.reset()
        XCTAssertFalse(timer.isArmed)
        XCTAssertNil(timer.update(healthy: false, now: 100), "disarmed until the nursery is heard again")
        timer.update(healthy: true, now: 0)
        XCTAssertNil(timer.update(healthy: false, now: 29))
        XCTAssertNil(timer.update(healthy: false, now: 58))
        XCTAssertEqual(timer.update(healthy: false, now: 59), .alarmStarted)
        timer.reset()
        XCTAssertFalse(timer.isAlerting)
        XCTAssertNil(timer.update(healthy: true, now: 60), "a reset alarm does not report clearing")
    }
}

final class ReconnectBackoffTests: XCTestCase {
    func testDoublesToThirtySecondsAndResets() {
        var backoff = ReconnectBackoff()
        XCTAssertEqual((0 ..< 8).map { _ in backoff.nextDelay() }, [1, 2, 4, 8, 16, 30, 30, 30])
        for _ in 0 ..< 100 { XCTAssertEqual(backoff.nextDelay(), 30) }
        backoff.reset()
        XCTAssertEqual(backoff.nextDelay(), 1)
    }

    /// Each wait is at most this long, and at most a fifth shorter.
    private func assertWaits(_ waits: [TimeInterval], _ longest: [TimeInterval], line: UInt = #line) {
        XCTAssertEqual(waits.count, longest.count, line: line)
        for (wait, longest) in zip(waits, longest) {
            XCTAssertLessThanOrEqual(wait, longest, line: line)
            XCTAssertGreaterThanOrEqual(wait, longest * 0.8, line: line)
        }
    }

    func testShortWaitsWithoutReception() {
        var backoff = ReconnectBackoff()
        assertWaits((0 ..< 6).map { _ in backoff.nextDelay(reached: false) }, [1, 2, 4, 5, 5, 5])
        XCTAssertEqual((0 ..< 6).map { _ in backoff.nextDelay() }, [1, 2, 4, 8, 16, 30])
    }

    func testAServerThatHangsWhileTheNetworkWorksIsLeftAloneMoreAndMore() {
        var backoff = ReconnectBackoff()
        assertWaits((0 ..< 7).map { _ in backoff.nextDelay(reached: false, networkWorks: true) }, [1, 2, 4, 8, 10, 10, 10])
    }

    func testPhonesDontAskASilentServerAllAtOnce() {
        for networkWorks in [false, true] {
            let waits = (0 ..< 50).map { _ -> TimeInterval in
                var backoff = ReconnectBackoff()
                for _ in 0 ..< 8 { _ = backoff.nextDelay(reached: false, networkWorks: networkWorks) }
                return backoff.nextDelay(reached: false, networkWorks: networkWorks)
            }
            XCTAssertGreaterThan(waits.max()! / waits.min()!, 1.05)
        }
    }

    func testTriesThatGetThroughStayApartWhateverIsBetweenThem() {
        var backoff = ReconnectBackoff()
        for _ in 0 ..< 10 { _ = backoff.nextDelay() }
        for _ in 0 ..< 10 {
            XCTAssertLessThanOrEqual(backoff.nextDelay(reached: false), 1)
            XCTAssertEqual(backoff.nextDelay(), 4)
        }
        backoff.reset()
        XCTAssertEqual(backoff.nextDelay(), 1)
    }
}

final class MediaTokenResultTests: XCTestCase {
    func testReadsTheTokenAndServerURL() {
        let body = Data(#"{"token":"jwt","wsUrl":"wss://example.livekit.cloud","roomName":"r","role":"owner","purpose":"audio"}"#.utf8)
        XCTAssertEqual(MediaTokenResult(status: 200, body: body), .token(token: "jwt", wsUrl: "wss://example.livekit.cloud", nursery: nil))
    }

    func testARefusalCountsOnlyIfTheNextAnswerIsOneToo() async {
        let token = MediaTokenResult.token(token: "jwt", wsUrl: "wss://x", nursery: nil)
        for (answers, result, waits) in [
            ([.accessRemoved, .accessRemoved], .accessRemoved, 1),
            ([.accessRemoved, token], token, 1),
            ([.accessRemoved, .retry], .retry, 1),
            ([token], token, 0),
            ([.retry], .retry, 0)
        ] as [([MediaTokenResult], MediaTokenResult, Int)] {
            var left = answers
            var waited = 0
            let found = await confirmingRefusal({ left.removeFirst() }, wait: { waited += 1 })
            XCTAssertEqual(found, result)
            XCTAssertEqual(waited, waits)
            XCTAssertTrue(left.isEmpty)
        }
    }

    func testStopsForGoodOnlyWhenAccessIsRefused() {
        XCTAssertEqual(MediaTokenResult(status: 401, body: Data()), .accessRemoved)
        XCTAssertEqual(MediaTokenResult(status: 403, body: Data()), .accessRemoved)
        for status in [400, 429, 500, 503] {
            XCTAssertEqual(MediaTokenResult(status: status, body: Data()), .retry)
        }
        XCTAssertEqual(MediaTokenResult(status: 200, body: Data("<html>".utf8)), .retry)
    }

    func testRecognisesTheNurseryByItsTokenMetadata() {
        XCTAssertTrue(isNurseryMetadata(#"{"role":"monitor"}"#))
        XCTAssertFalse(isNurseryMetadata(#"{"role":"owner"}"#))
        XCTAssertFalse(isNurseryMetadata(nil))
        XCTAssertFalse(isNurseryMetadata("not json"))
    }
}

final class ListeningHealthTests: XCTestCase {
    private func snapshot(subscribed: Bool = true, muted: Bool = false, playout: Bool = true, interrupted: Bool = false, connected: Bool = true, published: Bool = true, arriving: Bool = true, alive: Bool = true) -> ListeningSnapshot {
        ListeningSnapshot(connected: connected, microphonePublished: published, microphoneSubscribed: subscribed, microphoneMuted: muted, soundArriving: arriving, microphoneAlive: alive, playoutRunning: playout, interrupted: interrupted)
    }

    func testHealthyOnlyWhenSoundCanReachTheParent() {
        XCTAssertTrue(snapshot().isHearingNursery)
        XCTAssertFalse(snapshot(connected: false).isHearingNursery)
        XCTAssertFalse(snapshot(subscribed: false).isHearingNursery)
        XCTAssertFalse(snapshot(muted: true).isHearingNursery)
        XCTAssertFalse(snapshot(playout: false).isHearingNursery)
        XCTAssertFalse(snapshot(arriving: false).isHearingNursery, "connected, but nothing arrives")
        XCTAssertFalse(snapshot(alive: false).isHearingNursery, "only a dead microphone's silence arrives")
        XCTAssertTrue(snapshot(playout: false, interrupted: true).isHearingNursery, "a call is reported as paused, not as a drop")
    }

    /// Opening the app or switching rooms during a call: this phone can't play
    /// or subscribe, which says nothing about the nursery.
    func testDoesNotBlameTheNurseryDuringACall() {
        XCTAssertTrue(snapshot(subscribed: false, playout: false, interrupted: true, arriving: false, alive: false).isHearingNursery)
        // What the nursery itself does is still a drop.
        XCTAssertFalse(snapshot(playout: false, interrupted: true, published: false).isHearingNursery)
        XCTAssertFalse(snapshot(muted: true, playout: false, interrupted: true).isHearingNursery)
        XCTAssertFalse(snapshot(playout: false, interrupted: true, connected: false).isHearingNursery)
    }

    /// So a loss from before a call isn't over because of the call.
    func testOnlySoundThatArrivesProvesThatARoomIsBackDuringACall() {
        XCTAssertFalse(snapshot(playout: false, interrupted: true, arriving: false, alive: false).provesSound)
        XCTAssertFalse(snapshot(playout: false, interrupted: true, alive: false).provesSound)
        XCTAssertFalse(snapshot(muted: true, playout: false, interrupted: true).provesSound)
        XCTAssertTrue(snapshot(playout: false, interrupted: true).provesSound)
    }

    /// A nursery that says it is sending must be heard, even on a first start;
    /// one that isn't there yet, or a call in the way, is waited for.
    func testExpectsSoundOnlyFromANurseryThatSaysItIsSending() {
        XCTAssertTrue(snapshot(playout: false, arriving: false, alive: false).expectsSound)
        XCTAssertFalse(snapshot(connected: false).expectsSound)
        XCTAssertTrue(snapshot(subscribed: false, arriving: false, alive: false).expectsSound, "subscribing keeps failing")
        XCTAssertFalse(snapshot(subscribed: false, published: false).expectsSound)
        XCTAssertFalse(snapshot(muted: true).expectsSound)
        XCTAssertFalse(snapshot(interrupted: true).expectsSound)
    }

    /// The whole path: switch rooms ten seconds into a call, which nothing
    /// announces, and the room stays silent after it ends.
    func testARoomStillSilentAfterTheCallAlarmsSoonAfterIt() {
        let timer = DropAlertTimer(threshold: 30)
        var interruption = InterruptionTracker()
        timer.arm()
        interruption.foundHeld(now: 10)
        let callEnds = 300.0
        var alarmedAt: TimeInterval?
        for second in 10 ... 400 {
            let now = TimeInterval(second)
            if interruption.shouldProbe(now: now), now >= callEnds { interruption.ended() }
            let health = snapshot(subscribed: false, playout: false, interrupted: interruption.isInterrupted).isHearingNursery
            if timer.update(healthy: health, now: now) == .alarmStarted { alarmedAt = now }
        }
        XCTAssertNotNil(alarmedAt)
        XCTAssertGreaterThan(alarmedAt ?? 0, callEnds)
        XCTAssertLessThanOrEqual(alarmedAt ?? .infinity, callEnds + 36)
    }

    /// Review scenario: the nursery was heard, then the audio engine stops for
    /// good while every rejoin restores the subscription within 30s. The alarm
    /// must still go off.
    func testAnEngineThatNeverRestartsAlarmsDespiteRepeatedResubscribes() {
        let timer = DropAlertTimer(threshold: 30)
        timer.update(healthy: snapshot().isHearingNursery, now: 0)
        var events: [DropAlertTimer.Event] = []
        for second in 1 ... 120 {
            // Rejoin every 10s: subscription drops for 2s, then comes back.
            let resubscribing = second % 10 < 2
            let health = snapshot(subscribed: !resubscribing, playout: false).isHearingNursery
            if let event = timer.update(healthy: health, now: TimeInterval(second)) { events.append(event) }
        }
        XCTAssertEqual(events, [.alarmStarted])
        XCTAssertTrue(timer.isAlerting)
    }
}

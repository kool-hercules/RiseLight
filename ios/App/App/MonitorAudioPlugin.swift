import AVFoundation
import Foundation
import Capacitor
import WebKit

/// JS bridge for the parent's native nursery audio (utils/nativeMonitorAudio.ts).
@objc(MonitorAudioPlugin)
public class MonitorAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MonitorAudioPlugin"
    public let jsName = "MonitorAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recheck", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setNurseryName", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setMuted", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTalking", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBackgroundAudio", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBoost", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLostSoundRing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLoudAlerts", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playRingSample", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startDetectorTest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "detectorTestResult", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "allowNotifications", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getLevel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAudioMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLightSound", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCapturePermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelScheduled", returnType: CAPPluginReturnPromise)
    ]

    private var controller: NurseryAudioController?

    /// Runs bridge calls on the main thread in the order JS made them. (Each
    /// `Task` would be scheduled independently, so a 'light' then 'nursery'
    /// pair of audio-mode calls could land in the wrong order.)
    private func onMain(_ work: @escaping @MainActor () -> Void) {
        DispatchQueue.main.async { MainActor.assumeIsolated(work) }
    }

    /// Refuses every embedded frame that isn't the app's own. It has none, and
    /// Safari's check for fraudulent websites is off (MainViewController). For
    /// everything else, links and invitations included, Capacitor decides: it
    /// opens other sites in Safari.
    public override func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard let frame = navigationAction.targetFrame, !frame.isMainFrame else { return nil }
        let url = navigationAction.request.url
        let own = bridge?.config.localURL
        return own != nil && url?.scheme == own?.scheme && url?.host == own?.host ? nil : true
    }

    @MainActor
    private func sharedController() -> NurseryAudioController {
        if let controller { return controller }
        let created = NurseryAudioController()
        created.onStatus = { [weak self] status in
            self?.notifyListeners("statusChange", data: self?.controller?.dictionary(for: status) ?? status.dictionary)
        }
        // WebKit would let the page go on recording in the background, because this app may play there.
        created.onTalkCut = { [weak self] in self?.bridge?.webView?.setMicrophoneCaptureState(.none) }
        controller = created
        return created
    }

    @objc func start(_ call: CAPPluginCall) {
        guard let base = call.getString("apiBase"), let apiBase = URL(string: base), apiBase.scheme == "https" || apiBase.host == "localhost",
              let deviceId = call.getString("deviceId"), !deviceId.isEmpty,
              let secret = call.getString("secret"), !secret.isEmpty else {
            call.reject("apiBase (https), deviceId and secret are required")
            return
        }
        // Optional: without a nursery the server picks the device's home one.
        let nurseryId = call.getString("nurseryId")
        let nurseryName = call.getString("nurseryName")
        let muted = call.getBool("muted")
        let account = MonitorAccount(apiBase: apiBase, deviceId: deviceId, secret: secret)
        if call.getBool("readmitted") == true { onMain { [self] in sharedController().readmit(deviceId) } }
        guard call.getBool("alongside") == true else {
            onMain { [self] in
                let controller = sharedController()
                call.resolve(controller.dictionary(for: controller.start(account, nurseryId: nurseryId, nurseryName: nurseryName, muted: muted)))
            }
            return
        }
        guard let nurseryId else {
            call.reject("nurseryId is required alongside another room")
            return
        }
        onMain { [self] in
            let controller = sharedController()
            call.resolve(controller.dictionary(for: controller.startAlongside(account, nurseryId: nurseryId, nurseryName: nurseryName, muted: muted ?? false)))
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        let nurseryId = call.getString("nurseryId")
        onMain { [self] in
            if let nurseryId { controller?.stopAlongside(nurseryId) } else { controller?.stop() }
            call.resolve()
        }
    }

    @objc func recheck(_ call: CAPPluginCall) {
        let nurseryId = call.getString("nurseryId")
        onMain { [self] in
            controller?.recheck(nurseryId)
            call.resolve()
        }
    }

    @objc func setNurseryName(_ call: CAPPluginCall) {
        guard let nurseryId = call.getString("nurseryId") else {
            call.reject("nurseryId is required")
            return
        }
        let name = call.getString("name")
        onMain { [self] in
            controller?.setNurseryName(name, for: nurseryId)
            call.resolve()
        }
    }

    @objc func setMuted(_ call: CAPPluginCall) {
        let muted = call.getBool("muted") ?? false
        let nurseryId = call.getString("nurseryId")
        onMain { [self] in
            sharedController().setMuted(muted, for: nurseryId)
            call.resolve()
        }
    }

    /// The parent holds the talk button for this room, or let go.
    @objc func setTalking(_ call: CAPPluginCall) {
        guard let talking = call.getBool("talking"), let nurseryId = call.getString("nurseryId") else {
            call.reject("talking and nurseryId are required")
            return
        }
        onMain { [self] in
            sharedController().setTalking(talking, to: nurseryId)
            call.resolve()
        }
    }

    @objc func setBackgroundAudio(_ call: CAPPluginCall) {
        guard let enabled = call.getBool("enabled") else {
            call.reject("enabled is required")
            return
        }
        onMain { [self] in
            sharedController().setBackgroundAudio(enabled)
            call.resolve()
        }
    }

    @objc func setBoost(_ call: CAPPluginCall) {
        guard let gain = call.getDouble("gain"), gain.isFinite else {
            call.reject("gain is required")
            return
        }
        // Without it (a page from before each room had its own): every room.
        let nurseryId = call.getString("nurseryId")
        onMain { [self] in
            sharedController().setBoost(gain, for: nurseryId)
            call.resolve()
        }
    }

    /// For the moving level on the page, which asks several times a second.
    @objc func getLevel(_ call: CAPPluginCall) {
        let nurseryId = call.getString("nurseryId")
        onMain { [self] in call.resolve(controller?.level(of: nurseryId).map { ["level": $0] } ?? [:]) }
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        onMain { [self] in
            let controller = sharedController()
            call.resolve(controller.dictionary(for: controller.status))
        }
    }

    /// Off until the page has sent it once. A nursery never rings.
    @objc func setLostSoundRing(_ call: CAPPluginCall) {
        guard let enabled = call.getBool("enabled"), let nursery = call.getBool("nursery") else {
            call.reject("enabled and nursery are required")
            return
        }
        onMain { [self] in
            sharedController().setLostSoundRing(enabled: enabled, nursery: nursery)
            call.resolve()
        }
    }

    /// "Tell me when a room gets loud". Off until the page has turned it on.
    @objc func setLoudAlerts(_ call: CAPPluginCall) {
        guard let enabled = call.getBool("enabled") else {
            call.reject("enabled is required")
            return
        }
        onMain { [self] in
            sharedController().setLoudAlerts(enabled)
            call.resolve()
        }
    }

    @objc func playRingSample(_ call: CAPPluginCall) {
        onMain { [self] in call.resolve(["played": sharedController().playRingSample()]) }
    }

    /// Whether Apple's sound classifier works on a locked phone (AppleDetectorTest).
    @objc func startDetectorTest(_ call: CAPPluginCall) {
        onMain { [self] in call.resolve(["started": sharedController().startDetectorTest()]) }
    }

    @objc func detectorTestResult(_ call: CAPPluginCall) {
        onMain { [self] in sharedController().detectorTestResult { call.resolve($0) } }
    }

    @objc func allowNotifications(_ call: CAPPluginCall) {
        onMain { [self] in
            sharedController().allowNotifications()
            call.resolve()
        }
    }

    /// LocalNotifications.cancel for the night light, which opens the app. That
    /// one waits for the notification service on the queue every plugin call goes
    /// through, so a slow service would keep the monitor from starting.
    @objc func cancelScheduled(_ call: CAPPluginCall) {
        let ids = (call.getArray("ids") ?? []).compactMap { ($0 as? NSNumber)?.stringValue }
        NurseryAudioController.notifications { center in
            center.removePendingNotificationRequests(withIdentifiers: ids)
            call.resolve()
        }
    }

    /// What iOS Settings says now, for the nursery's own screen. Never prompts.
    @objc func getCapturePermission(_ call: CAPPluginCall) {
        func answer(for mediaType: AVMediaType) -> String {
            switch AVCaptureDevice.authorizationStatus(for: mediaType) {
            case .authorized: return "granted"
            case .notDetermined: return "prompt"
            default: return "denied"
            }
        }
        call.resolve(["camera": answer(for: .video), "microphone": answer(for: .audio)])
    }

    @objc func setAudioMode(_ call: CAPPluginCall) {
        // 'parent' is applied by the controller itself, never from JS.
        guard let mode = AudioSessionMode(rawValue: call.getString("mode") ?? ""), mode != .parent else {
            call.reject("mode must be 'light' or 'nursery'")
            return
        }
        onMain { [self] in
            sharedController().setCapturing(mode == .nursery)
            // The parent's playback session wins while it is listening.
            if controller?.isActive != true {
                // Only a microphone needs the session now. A light sound takes it when it plays.
                if mode == .nursery { AudioSessionMode.apply(mode) } else { AudioSessionMode.prepare(mode) }
                // After a nursery: other apps get it back once the microphone is off.
                sharedController().giveSessionBack()
            }
            call.resolve()
        }
    }

    /// A light sound or the chime plays from the page, which only the page knows.
    @objc func setLightSound(_ call: CAPPluginCall) {
        guard let playing = call.getBool("playing") else {
            call.reject("playing is required")
            return
        }
        onMain { [self] in
            sharedController().setLightSound(playing)
            call.resolve()
        }
    }
}

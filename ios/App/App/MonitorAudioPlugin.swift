import Foundation
import Capacitor

/// JS bridge for the parent's native nursery audio (utils/nativeMonitorAudio.ts).
@objc(MonitorAudioPlugin)
public class MonitorAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MonitorAudioPlugin"
    public let jsName = "MonitorAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setMuted", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAudioMode", returnType: CAPPluginReturnPromise)
    ]

    private var controller: NurseryAudioController?

    @MainActor
    private func sharedController() -> NurseryAudioController {
        if let controller { return controller }
        let created = NurseryAudioController()
        created.onStatus = { [weak self] status in
            self?.notifyListeners("statusChange", data: status.dictionary)
        }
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
        Task { @MainActor in
            let controller = sharedController()
            controller.start(apiBase: apiBase, deviceId: deviceId, secret: secret)
            call.resolve(controller.status.dictionary)
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        Task { @MainActor in
            controller?.stop()
            call.resolve()
        }
    }

    @objc func setMuted(_ call: CAPPluginCall) {
        let muted = call.getBool("muted") ?? false
        Task { @MainActor in
            sharedController().setMuted(muted)
            call.resolve()
        }
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        Task { @MainActor in
            call.resolve(sharedController().status.dictionary)
        }
    }

    @objc func setAudioMode(_ call: CAPPluginCall) {
        guard let mode = AudioSessionMode(rawValue: call.getString("mode") ?? "") else {
            call.reject("mode must be 'light' or 'nursery'")
            return
        }
        Task { @MainActor in
            // The parent's playback session wins while it is listening.
            if controller?.isActive != true { AudioSessionMode.apply(mode) }
            call.resolve()
        }
    }
}

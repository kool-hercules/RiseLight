import Capacitor
import UIKit

/// Tells the page where the app is while a room's picture is in iOS's small
/// window (JS side: utils/pictureWindow.ts). WebKit calls the page visible all
/// that time, and the camera would be sent to a locked phone.
@objc(PictureWindowPlugin)
public class PictureWindowPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PictureWindowPlugin"
    public let jsName = "PictureWindow"
    public let pluginMethods: [CAPPluginMethod] = []

    public override func load() {
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(cameToFront), name: UIApplication.didBecomeActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(wentAway), name: UIApplication.didEnterBackgroundNotification, object: nil)
        // iOS's only word about the lock, and only where there is a passcode.
        center.addObserver(self, selector: #selector(wasLocked), name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
    }

    @objc private func cameToFront() { say("front") }
    @objc private func wentAway() { say("away") }
    @objc private func wasLocked() { say("locked") }

    private func say(_ place: String) { notifyListeners("place", data: ["at": place]) }
}

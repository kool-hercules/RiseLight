import UIKit
import Capacitor
import WebKit

/// The app's web view controller (Main.storyboard). Exists to register the
/// plugins that live in this app target rather than in npm packages.
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(MonitorAudioPlugin())
        bridge?.registerPluginInstance(PictureSaverPlugin())
        bridge?.registerPluginInstance(PictureWindowPlugin())
    }

    /// Without Safari's check for fraudulent websites. The page is our own, from
    /// inside the app, and that check can keep it from starting: Capacitor's first
    /// script asks native something through prompt(), which WebKit holds back until
    /// the check is done. On a device without the list of such websites that took
    /// from 40 seconds to two minutes, with a blank screen and nothing monitored.
    override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let configuration = super.webViewConfiguration(for: instanceConfiguration)
        configuration.preferences.isFraudulentWebsiteWarningEnabled = false
        return configuration
    }
}

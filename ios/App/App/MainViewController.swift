import UIKit
import Capacitor

/// The app's web view controller (Main.storyboard). Exists to register the
/// plugins that live in this app target rather than in npm packages.
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(MonitorAudioPlugin())
    }
}

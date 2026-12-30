import Capacitor
import Photos

/// Adds one nursery picture to Photos (JS side: utils/savePicture.ts). It asks only
/// to add, so it can't see a photo that is there. Nothing is kept or sent.
@objc(PictureSaverPlugin)
public class PictureSaverPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PictureSaverPlugin"
    public let jsName = "PictureSaver"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "save", returnType: CAPPluginReturnPromise)
    ]

    /// Resolves only once Photos has it. Rejects with the code "denied" where the
    /// parent, or a restriction on this device, doesn't allow it.
    @objc func save(_ call: CAPPluginCall) {
        guard let picture = Data(base64Encoded: call.getString("data") ?? ""), !picture.isEmpty else {
            call.reject("No picture")
            return
        }
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else {
                call.reject("Not allowed to add photos", "denied")
                return
            }
            PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.forAsset().addResource(with: .photo, data: picture, options: nil)
            } completionHandler: { isSaved, error in
                if isSaved { call.resolve() } else { call.reject("Photos didn't take it", "failed", error) }
            }
        }
    }
}

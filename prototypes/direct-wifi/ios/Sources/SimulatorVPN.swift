#if targetEnvironment(simulator)
import LiveKitWebRTC
import ObjectiveC

/// Tests only. With a VPN on the Mac, WebRTC in a simulator offers nothing but
/// the VPN's address, which can't reach a server on the same Mac. LiveKit's
/// factory is private, so its connections are told here to leave the VPN out.
enum SimulatorVPN {
    static func ignore() {
        let selector = NSSelectorFromString("peerConnectionWithConfiguration:constraints:delegate:")
        guard let method = class_getInstanceMethod(LKRTCPeerConnectionFactory.self, selector) else { return }
        typealias Create = @convention(c) (LKRTCPeerConnectionFactory, Selector, LKRTCConfiguration, LKRTCMediaConstraints, AnyObject?) -> LKRTCPeerConnection?
        let original = unsafeBitCast(method_getImplementation(method), to: Create.self)
        let replacement: @convention(block) (LKRTCPeerConnectionFactory, LKRTCConfiguration, LKRTCMediaConstraints, AnyObject?) -> LKRTCPeerConnection? = { factory, configuration, constraints, delegate in
            let options = LKRTCPeerConnectionFactoryOptions()
            options.ignoreVPNNetworkAdapter = true
            factory.setOptions(options)
            return original(factory, selector, configuration, constraints, delegate)
        }
        method_setImplementation(method, imp_implementationWithBlock(replacement))
    }
}
#endif

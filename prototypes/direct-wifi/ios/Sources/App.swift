import AVFoundation
import SwiftUI
import WebKit

@main
struct PrototypeApp: App {
    var body: some Scene { WindowGroup { Start() } }
}

struct Start: View {
    enum Role { case nursery, parent }
    @State private var setup = Setup()
    @State private var role: Role?
    @AppStorage("server") private var server = ""
    @AppStorage("code") private var code = ""

    var body: some View {
        switch role {
        case .nursery: Nursery(setup: setup).ignoresSafeArea(edges: .bottom)
        case .parent: ParentView(setup: setup)
        case nil:
            Form {
                Section("From the Mac") {
                    TextField("Mac address", text: $server).keyboardType(.numbersAndPunctuation)
                    TextField("Code", text: $code).keyboardType(.numberPad)
                }
                Button("This is the iPad in the nursery") { open(.nursery) }
                Button("This is the parent's iPhone") { open(.parent) }
            }
            .onAppear(perform: fromArguments)
        }
    }

    private func open(_ next: Role) {
        setup.server = server.contains(":") ? server : "\(server):17870"
        setup.code = code
        role = next
    }

    /// The simulator script starts the app with -role, -server and so on.
    private func fromArguments() {
        let given = UserDefaults.standard
        guard let wanted = given.string(forKey: "role") else { return }
        server = given.string(forKey: "server") ?? server
        code = given.string(forKey: "code") ?? code
        setup.relay = given.bool(forKey: "relay")
        setup.silent = given.bool(forKey: "silent")
        if given.double(forKey: "hold") > 0 { setup.hold = given.double(forKey: "hold") }
        open(wanted == "nursery" ? .nursery : .parent)
    }
}

struct ParentView: View {
    let setup: Setup
    @StateObject private var parent = Parent()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(parent.alarm ? "ALARM: no sound" : parent.playing == .direct ? "Direct on Wi-Fi" : parent.playing == .livekit ? "Through LiveKit" : "Connecting")
                .font(.largeTitle.bold())
            ScrollView { Text(parent.lines.joined(separator: "\n")).font(.caption.monospaced()).frame(maxWidth: .infinity, alignment: .leading) }
        }
        .padding()
        .background(parent.alarm ? .red : parent.playing == .direct ? .green.opacity(0.35) : .orange.opacity(0.35))
        .task { await parent.start(setup) }
    }
}

/// The nursery is the web page inside a WKWebView, as in the real iPad app.
struct Nursery: UIViewRepresentable {
    let setup: Setup

    func makeCoordinator() -> Pages { Pages() }
    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(context.coordinator, forURLScheme: "prototype")
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.uiDelegate = context.coordinator
        view.isInspectable = true
        UIApplication.shared.isIdleTimerDisabled = true
        let setup = setup
        Task { @MainActor in
            var real = true
            #if targetEnvironment(simulator)
            real = false
            #else
            try? AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .defaultToSpeaker])
            _ = await AVCaptureDevice.requestAccess(for: .video)
            _ = await AVCaptureDevice.requestAccess(for: .audio)
            #endif
            let id = "ios-ipad-\(Int.random(in: 1000 ... 9999))"
            guard let device = try? await Api(server: setup.server).post("/admin/device", ["code": setup.code, "id": id, "kind": "nursery", "nurseryId": "ios"]),
                  let secret = device["secret"] as? String else {
                view.loadHTMLString("<h1>Can't reach the Mac. Check the address, the code and that both are on the same Wi-Fi.</h1>", baseURL: nil)
                return
            }
            view.load(URLRequest(url: URL(string: "prototype://localhost/web/nursery.html?server=\(setup.server)&id=\(id)&secret=\(secret)&nursery=ios\(real ? "&real=1" : "")")!))
        }
        return view
    }
    func updateUIView(_: WKWebView, context _: Context) {}

    final class Pages: NSObject, WKURLSchemeHandler, WKUIDelegate {
        func webView(_: WKWebView, start task: WKURLSchemeTask) {
            let url = task.request.url!
            let file = url.lastPathComponent == "livekit-client.mjs" ? "livekit-client.esm.mjs" : url.path
            guard let data = try? Data(contentsOf: Bundle.main.bundleURL.appendingPathComponent(file)) else {
                return task.didFailWithError(URLError(.fileDoesNotExist))
            }
            let type = url.pathExtension == "html" ? "text/html" : "text/javascript"
            task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": type, "Access-Control-Allow-Origin": "*"])!)
            task.didReceive(data)
            task.didFinish()
        }
        func webView(_: WKWebView, stop _: WKURLSchemeTask) {}
        func webView(_: WKWebView, requestMediaCapturePermissionFor _: WKSecurityOrigin, initiatedByFrame _: WKFrameInfo, type _: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) { decisionHandler(.grant) }
    }
}

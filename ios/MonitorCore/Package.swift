// swift-tools-version:5.9

import PackageDescription

// Pure, platform-free logic for the parent's native monitor audio, kept out of
// the app target so it can be unit tested with `swift test` (no simulator).
let package = Package(
    name: "MonitorCore",
    platforms: [.iOS(.v13), .macOS(.v10_15)],
    products: [
        .library(name: "MonitorCore", targets: ["MonitorCore"])
    ],
    targets: [
        .target(name: "MonitorCore"),
        .testTarget(name: "MonitorCoreTests", dependencies: ["MonitorCore"])
    ]
)

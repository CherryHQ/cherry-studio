// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "InferenceMetricsHelper",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "cherry-inference-metrics", targets: ["InferenceMetricsHelper"])],
    targets: [
        .executableTarget(
            name: "InferenceMetricsHelper",
            path: "Sources",
            linkerSettings: [
                .linkedFramework("IOKit"),
                .linkedFramework("Foundation"),
            ]
        )
    ]
)

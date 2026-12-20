// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "AppleCalendarHelper",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "cherry-apple-calendar", targets: ["AppleCalendarHelper"])],
    targets: [
        .executableTarget(name: "AppleCalendarHelper"),
        .testTarget(name: "AppleCalendarHelperTests", dependencies: ["AppleCalendarHelper"]),
    ]
)

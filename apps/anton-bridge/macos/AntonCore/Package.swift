// swift-tools-version:5.9
import PackageDescription

#if canImport(Darwin)
let platforms: [SupportedPlatform] = [.macOS(.v13)]
#else
// The rule module uses Foundation only; Linux shells link the same functions.
let platforms: [SupportedPlatform] = []
#endif

let package = Package(
  name: "AntonCore",
  platforms: platforms,
  products: [.library(name: "AntonCore", targets: ["AntonCore"])],
  targets: [
    .target(name: "AntonCore"),
    .testTarget(name: "AntonCoreTests", dependencies: ["AntonCore"]),
  ]
)

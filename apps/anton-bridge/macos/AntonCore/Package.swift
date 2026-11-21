// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "AntonCore",
  platforms: [.macOS(.v13)],
  products: [.library(name: "AntonCore", targets: ["AntonCore"])],
  targets: [
    .target(name: "AntonCore"),
    .testTarget(name: "AntonCoreTests", dependencies: ["AntonCore"]),
  ]
)

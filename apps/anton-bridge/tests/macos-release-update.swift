import CryptoKit
import Foundation

@main
struct AntonReleaseUpdateChecks {
  static func main() throws {
    let data = Data("disk image payload".utf8)
    let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    let version = "0.1.12"
    let repository = AntonReleaseUpdate.repository
    let name = AntonReleaseUpdate.imageName
    let download = "https://github.com/\(repository)/releases/download/v\(version)/"
    let image = AntonReleaseUpdate.Asset(
      name: name, state: "uploaded", digest: "sha256:" + digest, size: UInt64(data.count),
      browser_download_url: URL(string: download + name)!
    )
    let signature = AntonReleaseUpdate.Asset(
      name: AntonReleaseUpdate.signatureName, state: "uploaded", digest: nil, size: 72,
      browser_download_url: URL(string: download + AntonReleaseUpdate.signatureName)!
    )
    let release = AntonReleaseUpdate.Release(tag_name: "v" + version, draft: false, prerelease: false, assets: [image, signature])
    let update = try AntonReleaseUpdate.select(release, installed: "0.1.9")!
    precondition(update.version == version)
    let sameVersion = try AntonReleaseUpdate.select(release, installed: version)
    let downgrade = try AntonReleaseUpdate.select(release, installed: "0.2.0")
    precondition(sameVersion == nil && downgrade == nil)

    let draft = AntonReleaseUpdate.Release(tag_name: "v" + version, draft: true, prerelease: false, assets: [image, signature])
    let draftResult = try AntonReleaseUpdate.select(draft, installed: "0.1.9")
    precondition(draftResult == nil)
    let malformed = AntonReleaseUpdate.Release(tag_name: "v0.1.012", draft: false, prerelease: false, assets: [image, signature])
    let malformedResult = try AntonReleaseUpdate.select(malformed, installed: "0.1.9")
    precondition(malformedResult == nil)
    let unsigned = AntonReleaseUpdate.Release(tag_name: "v" + version, draft: false, prerelease: false, assets: [image])
    precondition((try? AntonReleaseUpdate.select(unsigned, installed: "0.1.9")) == nil)

    let otherRepository = AntonReleaseUpdate.Asset(
      name: name, state: "uploaded", digest: image.digest, size: image.size,
      browser_download_url: URL(string: download.replacingOccurrences(of: repository, with: "example/antoncode") + name)!
    )
    let wrongSource = AntonReleaseUpdate.Release(
      tag_name: "v" + version, draft: false, prerelease: false, assets: [otherRepository, signature]
    )
    precondition((try? AntonReleaseUpdate.select(wrongSource, installed: "0.1.9")) == nil)

    let key = P256.Signing.PrivateKey()
    let message = Data("anton-macos-update-v1\n\(version)\n\(name)\n\(data.count)\n\(digest)\n".utf8)
    let signed = try key.signature(for: message).derRepresentation
    try update.verifySignature(signed, publicKey: key.publicKey.derRepresentation)
    let wrongKey = P256.Signing.PrivateKey().publicKey.derRepresentation
    precondition((try? update.verifySignature(signed, publicKey: wrongKey)) == nil)
    let tampered = try key.signature(for: message + Data("tampered".utf8)).derRepresentation
    precondition((try? update.verifySignature(tampered, publicKey: key.publicKey.derRepresentation)) == nil)

    let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("anton-release-check-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: temporary) }
    try data.write(to: temporary, options: .withoutOverwriting)
    try update.verifyImage(temporary)
    try Data(repeating: 0, count: data.count).write(to: temporary, options: .atomic)
    precondition((try? update.verifyImage(temporary)) == nil)
    print("Verified update selection, origin, signing key, signed metadata, and DMG integrity")
  }
}

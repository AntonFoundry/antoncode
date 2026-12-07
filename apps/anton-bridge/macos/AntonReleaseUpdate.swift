import Cocoa
import CryptoKit

/// Selects a signed Apple silicon release newer than the installed version.
struct AntonReleaseUpdate {
  static let repository = "AntonFoundry/antoncode"
  static let imageName = "Anton-macos-arm64.dmg"
  static let signatureName = imageName + ".sig"
  static let latest = URL(string: "https://api.github.com/repos/\(repository)/releases/latest")!

  struct Release: Decodable {
    let tag_name: String
    let draft: Bool
    let prerelease: Bool
    let assets: [Asset]
  }

  struct Asset: Decodable {
    let name: String
    let state: String
    let digest: String?
    let size: UInt64
    let browser_download_url: URL
  }

  let version: String
  let image: Asset
  let signature: Asset
  let digest: String

  static func versionParts(_ value: String) -> [Int]? {
    let parts = value.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 3 else { return nil }
    let numbers = parts.compactMap { field -> Int? in
      guard let number = Int(field), number >= 0, String(number) == field else { return nil }
      return number
    }
    return numbers.count == 3 ? numbers : nil
  }

  static func select(_ release: Release, installed: String) throws -> Self? {
    guard !release.draft, !release.prerelease, release.tag_name.hasPrefix("v"),
          let current = versionParts(installed) else { return nil }
    let version = String(release.tag_name.dropFirst())
    guard let available = versionParts(version), current.lexicographicallyPrecedes(available) else { return nil }
    func asset(_ name: String) throws -> Asset {
      let url = "https://github.com/\(repository)/releases/download/\(release.tag_name)/\(name)"
      guard let asset = release.assets.first(where: { $0.name == name }),
            asset.state == "uploaded", asset.size > 0, asset.browser_download_url.absoluteString == url else {
        throw UpdateError.invalid("The release is missing its published \(name) asset.")
      }
      return asset
    }
    let image = try asset(imageName)
    let signature = try asset(signatureName)
    guard image.size < 2 * 1024 * 1024 * 1024, signature.size <= 80,
          let digest = image.digest, digest.hasPrefix("sha256:") else {
      throw UpdateError.invalid("The release does not have a valid DMG checksum.")
    }
    let checksum = String(digest.dropFirst(7))
    guard checksum.utf8.count == 64, checksum.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
      throw UpdateError.invalid("The release does not have a valid DMG checksum.")
    }
    return Self(version: version, image: image, signature: signature, digest: checksum)
  }

  func verifySignature(_ data: Data, publicKey: Data) throws {
    let key = try P256.Signing.PublicKey(derRepresentation: publicKey)
    let signature = try P256.Signing.ECDSASignature(derRepresentation: data)
    let message = Data("anton-macos-update-v1\n\(version)\n\(Self.imageName)\n\(image.size)\n\(digest)\n".utf8)
    guard key.isValidSignature(signature, for: message) else {
      throw UpdateError.invalid("The release signature could not be verified.")
    }
  }

  func verifyImage(_ url: URL) throws {
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    var hash = SHA256()
    var size: UInt64 = 0
    while let data = try file.read(upToCount: 1024 * 1024), !data.isEmpty {
      size += UInt64(data.count)
      guard size <= image.size else { throw UpdateError.invalid("The downloaded DMG is too large.") }
      hash.update(data: data)
    }
    let checksum = hash.finalize().map { String(format: "%02x", $0) }.joined()
    guard size == image.size, checksum == digest else {
      throw UpdateError.invalid("The downloaded DMG does not match the signed checksum.")
    }
  }
}

private enum UpdateError: LocalizedError {
  case invalid(String)

  var errorDescription: String? {
    switch self {
    case .invalid(let message): return message
    }
  }
}

/// Schedules checks and hands off a verified update only after the Harness stops cleanly.
@MainActor
final class AntonUpdater: NSObject {
  private struct Busy: Decodable { let busy: Bool?; let read: String }
  private struct Stopped: Decodable { let stopped: Bool }

  private let bridgeURL: URL
  private let configuration = URLSessionConfiguration.ephemeral
  private lazy var session = URLSession(configuration: configuration)
  private var checking = false
  private var stagedUpdate: (version: String, digest: String, folder: URL)?
  private let mayInstall: () -> Bool

  private static let automaticKey = "AntonAutomaticallyInstallUpdates"
  var automaticallyInstalls: Bool {
    UserDefaults.standard.object(forKey: Self.automaticKey) as? Bool ?? true
  }

  init(bridgeURL: URL, mayInstall: @escaping () -> Bool) {
    self.bridgeURL = bridgeURL
    self.mayInstall = mayInstall
    configuration.timeoutIntervalForRequest = 60
    configuration.timeoutIntervalForResource = 45 * 60
  }

  func start() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in self?.check(manual: false) }
    let timer = Timer(timeInterval: 3600, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.check(manual: false) }
    }
    RunLoop.main.add(timer, forMode: .common)
  }

  @objc func toggleAutomaticallyInstalls() {
    UserDefaults.standard.set(!automaticallyInstalls, forKey: Self.automaticKey)
    if automaticallyInstalls {
      check(manual: false)
    } else if !checking {
      discardStagedUpdate()
    }
  }

  @objc func checkNow() {
    check(manual: true)
  }

  private func check(manual: Bool) {
    guard !checking else {
      if manual { alert("Anton is already checking or preparing an update.") }
      return
    }
    checking = true
    Task {
      defer { checking = false }
      do {
        try await update(manual: manual)
      } catch {
        NSLog("Anton update: %@", error.localizedDescription)
        if manual { alert(error.localizedDescription) }
      }
    }
  }

  private func update(manual: Bool) async throws {
    let bundle = Bundle.main
    guard let installedVersion = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
          AntonReleaseUpdate.versionParts(installedVersion) != nil,
          let encodedKey = bundle.object(forInfoDictionaryKey: "AntonUpdatePublicKey") as? String,
          let key = Data(base64Encoded: encodedKey) else {
      throw UpdateError.invalid("This build does not contain a release version and update key.")
    }
    var request = URLRequest(url: AntonReleaseUpdate.latest, cachePolicy: .reloadIgnoringLocalCacheData)
    request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
    request.setValue("Anton/\(installedVersion)", forHTTPHeaderField: "User-Agent")
    let (data, response) = try await session.data(for: request)
    try Self.validate(response, hosts: ["api.github.com"])
    let release = try JSONDecoder().decode(AntonReleaseUpdate.Release.self, from: data)
    guard let update = try AntonReleaseUpdate.select(release, installed: installedVersion) else {
      discardStagedUpdate()
      if manual { alert("Anton \(installedVersion) is up to date.") }
      return
    }
    if manual && !confirm(version: update.version) { return }
    guard manual || automaticallyInstalls else { return }
    guard try await idle() else {
      if manual { alert("The Harness is busy or its status is unavailable. Check again after running work finishes.") }
      return
    }

    let installed = bundle.bundleURL.resolvingSymlinksInPath()
    guard installed.lastPathComponent == "Anton.app",
          FileManager.default.isWritableFile(atPath: installed.deletingLastPathComponent().path) else {
      if manual { alert("Move Anton.app to Applications or a writable Applications folder to install updates.") }
      return
    }

    let folder = try await prepare(update, for: installed, key: key)
    guard manual || automaticallyInstalls else {
      discardStagedUpdate()
      return
    }
    guard try await idle() else {
      if manual { alert("The update is ready. Install it once the Harness is idle.") }
      return
    }
    let install = Process()
    install.executableURL = URL(fileURLWithPath: "/bin/sh")
    install.arguments = [
      folder.appendingPathComponent("install-update.sh").path,
      String(ProcessInfo.processInfo.processIdentifier), installed.path, folder.path,
    ]
    install.standardInput = FileHandle.nullDevice
    install.standardOutput = FileHandle.nullDevice
    install.standardError = FileHandle.nullDevice
    var stopURL = URLComponents(url: bridgeURL.appendingPathComponent("bridge/api/harness/stop"), resolvingAgainstBaseURL: false)!
    stopURL.queryItems = [URLQueryItem(name: "waitMs", value: "0")]
    var stop = URLRequest(url: stopURL.url!)
    stop.httpMethod = "POST"
    let (answer, stopped) = try await session.data(for: stop)
    guard (stopped as? HTTPURLResponse)?.statusCode == 200,
          (try? JSONDecoder().decode(Stopped.self, from: answer).stopped) == true else {
      if manual { alert("Anton could not stop the Harness safely. Check again after running work finishes.") }
      return
    }

    do {
      try install.run()
      stagedUpdate = nil
      NSApp.terminate(nil)
    } catch {
      var start = URLRequest(url: bridgeURL.appendingPathComponent("bridge/api/harness/start"))
      start.httpMethod = "POST"
      _ = try? await session.data(for: start)
      throw error
    }
  }

  private func discardStagedUpdate() {
    guard let prepared = stagedUpdate else { return }
    try? FileManager.default.removeItem(at: prepared.folder)
    stagedUpdate = nil
  }

  func shutDown() {
    discardStagedUpdate()
  }

  private func prepare(_ update: AntonReleaseUpdate, for installed: URL, key: Data) async throws -> URL {
    if let prepared = stagedUpdate, prepared.version == update.version, prepared.digest == update.digest {
      return prepared.folder
    }
    discardStagedUpdate()
    let (signature, signatureResponse) = try await session.data(from: update.signature.browser_download_url)
    try Self.validate(signatureResponse, hosts: Self.downloadHosts)
    try update.verifySignature(signature, publicKey: key)

    let (image, imageResponse) = try await session.download(from: update.image.browser_download_url)
    defer { try? FileManager.default.removeItem(at: image) }
    try Self.validate(imageResponse, hosts: Self.downloadHosts)
    let folder = installed.deletingLastPathComponent().appendingPathComponent(".AntonUpdate-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    do {
      try await Task.detached(priority: .utility) {
        try Self.stage(update, image: image, folder: folder)
      }.value
      stagedUpdate = (version: update.version, digest: update.digest, folder: folder)
      return folder
    } catch {
      try? FileManager.default.removeItem(at: folder)
      throw error
    }
  }

  private func idle() async throws -> Bool {
    guard mayInstall() else { return false }
    let (data, response) = try await session.data(from: bridgeURL.appendingPathComponent("bridge/api/busy"))
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { return false }
    let status = try JSONDecoder().decode(Busy.self, from: data)
    return status.busy == false && ["report", "not-running"].contains(status.read) && mayInstall()
  }

  private static let downloadHosts: Set<String> = ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]

  private static func validate(_ response: URLResponse, hosts: Set<String>) throws {
    guard let response = response as? HTTPURLResponse, response.statusCode == 200,
          let url = response.url, url.scheme == "https", let host = url.host, hosts.contains(host) else {
      throw UpdateError.invalid("GitHub did not return the expected update response.")
    }
  }

  private nonisolated static func stage(_ update: AntonReleaseUpdate, image: URL, folder: URL) throws {
    try update.verifyImage(image)
    let mount = folder.appendingPathComponent("disk", isDirectory: true)
    let staged = folder.appendingPathComponent(".anton-staging.app", isDirectory: true)
    try FileManager.default.createDirectory(at: mount, withIntermediateDirectories: false)
    try run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount.path, image.path])
    defer { try? run("/usr/bin/hdiutil", ["detach", mount.path]) }
    let app = mount.appendingPathComponent("Anton.app", isDirectory: true)
    guard let bundle = Bundle(url: app), bundle.bundleIdentifier == Bundle.main.bundleIdentifier,
          bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String == update.version else {
      throw UpdateError.invalid("The signed DMG does not contain the expected Anton version.")
    }
    try run("/usr/bin/ditto", [app.path, staged.path])
    try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", staged.path])
    guard let helper = Bundle.main.url(forResource: "install-update", withExtension: "sh") else {
      throw UpdateError.invalid("The update installer helper is missing.")
    }
    try FileManager.default.copyItem(at: helper, to: folder.appendingPathComponent("install-update.sh"))
  }

  private nonisolated static func run(_ executable: String, _ arguments: [String]) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    process.standardOutput = FileHandle.nullDevice
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
      throw UpdateError.invalid("macOS could not prepare the signed update (\(URL(fileURLWithPath: executable).lastPathComponent)).")
    }
  }

  private func confirm(version: String) -> Bool {
    let dialog = NSAlert()
    dialog.messageText = "Anton \(version) is available"
    dialog.informativeText = "Download and install it from AntonFoundry’s GitHub releases? Anton will restart when the Harness is idle."
    dialog.addButton(withTitle: "Download and Install")
    dialog.addButton(withTitle: "Later")
    NSApp.activate(ignoringOtherApps: true)
    return dialog.runModal() == .alertFirstButtonReturn
  }

  private func alert(_ text: String) {
    let dialog = NSAlert()
    dialog.messageText = "Anton Updates"
    dialog.informativeText = text
    NSApp.activate(ignoringOtherApps: true)
    dialog.runModal()
  }
}

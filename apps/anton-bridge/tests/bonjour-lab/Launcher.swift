import Cocoa
import Security

// Deliberately independent of the production launcher and its state, watchdog,
// control port and singleton. The only state is owned by this process.
@main
final class BonjourLab: NSObject, NSApplicationDelegate {
  private static let identity = "dev.antoncode.anton.bonjour-lab"
  private var child: Process?
  private var input: Pipe?

  static func main() {
    guard Bundle.main.bundleIdentifier == identity else { exit(2) }
    let application = NSApplication.shared
    let delegate = BonjourLab()
    application.delegate = delegate
    application.run()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let args = Array(CommandLine.arguments.dropFirst())
    guard args.count == 4, args[0] == "--confirm-isolated-bonjour-lab",
      ["off", "on"].contains(args[1]), ["off", "on"].contains(args[2]), ["off", "on"].contains(args[3]),
      let resources = Bundle.main.resourceURL else { exit(2) }
    let peers = NSRunningApplication.runningApplications(withBundleIdentifier: Self.identity)
    guard !peers.contains(where: { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }) else { exit(2) }
    var random = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, random.count, &random) == errSecSuccess else { exit(2) }
    let token = random.map { String(format: "%02x", $0) }.joined()
    let process = Process()
    let pipe = Pipe()
    process.executableURL = resources.appendingPathComponent("bin/bonjour-lab-fixture")
    process.currentDirectoryURL = resources
    process.environment = [:]
    process.standardInput = pipe
    process.terminationHandler = { _ in DispatchQueue.main.async { NSApp.terminate(nil) } }
    do {
      try process.run()
      try pipe.fileHandleForWriting.write(contentsOf: Data("anton-bonjour-lab-v2 \(args[1]) \(args[2]) \(args[3]) \(token)\n".utf8))
    } catch { try? pipe.fileHandleForWriting.close(); exit(2) }
    child = process
    input = pipe
    NSApp.setActivationPolicy(.regular)
    NSApp.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = "Anton Bonjour Lab — Port 43742"
    alert.informativeText = "Disposable test token (do not record): \(token)"
    alert.addButton(withTitle: "Stop Lab")
    alert.runModal()
    NSApp.terminate(nil)
  }

  func applicationWillTerminate(_ notification: Notification) {
    try? input?.fileHandleForWriting.close()
  }
}

import Cocoa
import Darwin
import Security
import ServiceManagement
import UserNotifications

@main
struct AntonMain {
  static func main() {
    let app = NSApplication.shared
    let delegate = AntonApp()
    app.delegate = delegate
    app.run()
  }
}

/// The menu-bar controller: it supervises the local bridge, reflects the
/// Harness state in the status item, escalates into the recovery profile when
/// the Harness will not stay up, presents Agent Mail consent prompts, and
/// delivers the notifications the agent queues through the bridge.
final class AntonApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
  private struct BridgeStatus: Decodable {
    let harness: Harness
  }

  private struct Harness: Decodable {
    let running: Bool
  }

  private struct RecoveryState: Decodable {
    let repair: String
  }

  private struct NotifyPending: Decodable {
    let notifications: [Notification]
    struct Notification: Decodable {
      let id: String
      let title: String
      let body: String
      let backgroundOnly: Bool?
    }
  }

  private var bridge: Process?
  private var c0ntextEngine: Process?
  private var c0ntextApiKey: String?
  private var c0ntextConfigURL: URL?
  private var engineRestartSeen = false
  private var engineRestartDeadline: Date?
  // Engine lifecycle: an unexpected death relaunches with capped backoff,
  // but never while the app is going down or a planned stop/restart is in
  // flight. A planned stop/restart sets `engineIntentionalStop` so its late
  // terminationHandler does not look like a crash.
  private var appTerminating = false
  private var engineIntentionalStop = false
  private var engineRestartAttempts = 0
  private var engineLaunchTime: Date?
  private var nativeConsentSeed: Data?
  private var nativeConsentPanel: NativeConsentPanel?
  private var nativeConsentExpiresAt: Int64 = 0
  private var nativeConsentPolling = false
  private var statusItem: NSStatusItem?
  private var startItem: NSMenuItem?
  private var stopItem: NSMenuItem?
  private var restartItem: NSMenuItem?
  private var recoveryItem: NSMenuItem?
  private var loginItem: NSMenuItem?
  private var automaticUpdateItem: NSMenuItem?
  private var pollTimer: Timer?
  private var harnessState: HarnessState = .transitioning
  private var consecutivePollFailures = 0
  // Watchdog: a harness that stays down without a user stop, or a bridge that
  // dies repeatedly, escalates into the recovery profile.
  private var recoveryMode = false
  private var terminatingBridge = false
  private var userStopped = false
  private var stoppedSince: Date?
  private var bridgeDeaths: [Date] = []
  private var recoveryUIOpened = false
  // The bridge listens on the loopback address it reports as `listening_on`.
  // Polling 127.0.0.1 (not the antoncode.localhost alias) keeps ATS and the
  // system resolver out of the status path entirely.
  private let bridgeURL = URL(string: "http://127.0.0.1:3742")!
  @MainActor
  private lazy var updater = AntonUpdater(bridgeURL: bridgeURL) { [weak self] in
    guard let self else { return false }
    return !self.recoveryMode && !self.appTerminating
  }
  /// The native window showing the bridge Web UI; created on first open.
  private lazy var windowController: AntonWindowController = {
    let controller = AntonWindowController(origin: bridgeURL)
    controller.onClose = { [weak self] in self?.windowDidClose() }
    controller.manageNotifications = { [weak self] enabled, reply in
      guard let self else { return reply("off") }
      self.manageNotifications(enabled, reply: reply)
    }
    return controller
  }()

  func applicationDidFinishLaunching(_ notification: Notification) {
    // Single instance: a second launch (double-open, script launching the
    // binary directly after a failed `open`) would register a duplicate
    // status item. The first instance wins; this one exits before installing
    // any UI or the bridge.
    let others = NSRunningApplication.runningApplications(withBundleIdentifier: "dev.antoncode.anton")
      .filter { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
    if let existing = others.first {
      NSLog("Anton: instance already running (pid \(existing.processIdentifier)) — exiting")
      exit(0)
    }
    NSApp.setActivationPolicy(.accessory)
    installMainMenu()
    installMenu()
    UNUserNotificationCenter.current().delegate = notificationDelegate
    UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
      let authorized = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
      DispatchQueue.main.async { self?.authorizedBySystem = authorized }
    }
    launchC0ntextEngine()
    launchBridge()
    beginStatusPolling()
    updater.start()
  }

  /// AppKit asks here before the app actually tears down. Do the bounded
  /// child shutdown synchronously so a stuck bridge or engine cannot be
  /// reparented to launchd when the process exits.
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    tearDownChildrenForTermination()
    return .terminateNow
  }

  /// Fallback for termination paths that bypass `applicationShouldTerminate`
  /// (e.g. a forced quit). The teardown is idempotent, so a second call is a
  /// no-op.
  func applicationWillTerminate(_ notification: Notification) {
    updater.shutDown()
    tearDownChildrenForTermination()
  }

  /// Stop both owned children, waiting briefly for a clean exit before
  /// escalating to SIGKILL. The whole path is capped at roughly six seconds
  /// so quitting the app never hangs, and it runs at most once.
  private func tearDownChildrenForTermination() {
    guard !appTerminating else { return }
    appTerminating = true
    engineIntentionalStop = true
    pollTimer?.invalidate()
    pollTimer = nil
    nativeConsentPanel?.close()
    nativeConsentPanel = nil
    nativeConsentSeed = nil
    c0ntextApiKey = nil
    terminatingBridge = true
    let bridgeProcess = bridge
    let engineProcess = c0ntextEngine
    bridge = nil
    c0ntextEngine = nil
    let deadline = Date().addingTimeInterval(6)
    terminateChild(bridgeProcess, label: "bridge", deadline: deadline)
    terminateChild(engineProcess, label: "c0ntext engine", deadline: deadline)
  }

  /// Ask a child to exit, wait briefly, then SIGKILL it if it is still alive.
  /// `waitUntilExit` alone waits forever on a child stuck in shutdown; this
  /// bounds the wait and reaps the process on both paths. When `deadline` is
  /// set, each wait is clipped to the time left in the shared shutdown budget.
  private func terminateChild(_ process: Process?, label: String, deadline: Date? = nil) {
    guard let process, process.isRunning else { return }
    process.terminate()
    let cleanTimeout = budget(default: 3, deadline: deadline)
    if waitForChild(process, timeout: cleanTimeout) {
      NSLog("Anton: \(label) (pid \(process.processIdentifier)) exited cleanly")
      return
    }
    // Carve out an explicit race: terminationHandler may have reaped it in
    // the window between our wait timing out and the kill.
    guard process.isRunning else {
      NSLog("Anton: \(label) (pid \(process.processIdentifier)) exited during escalation")
      return
    }
    let killTimeout = budget(default: 1, deadline: deadline)
    NSLog("Anton: \(label) (pid \(process.processIdentifier)) did not exit in \(Int(cleanTimeout))s — sending SIGKILL")
    kill(process.processIdentifier, SIGKILL)
    _ = waitForChild(process, timeout: killTimeout)
  }

  /// Clamp a per-step timeout to the remaining shared shutdown budget.
  private func budget(default seconds: TimeInterval, deadline: Date?) -> TimeInterval {
    guard let deadline else { return seconds }
    return max(0, min(seconds, deadline.timeIntervalSinceNow))
  }

  /// Wait for `process` with a bounded timeout. Returns true only when the
  /// child actually exited inside the window.
  private func waitForChild(_ process: Process, timeout: TimeInterval) -> Bool {
    let semaphore = DispatchSemaphore(value: 0)
    DispatchQueue.global(qos: .utility).async {
      process.waitUntilExit()
      semaphore.signal()
    }
    return semaphore.wait(timeout: .now() + timeout) == .success
  }

  private func launchBridge(profile bridgeProfile: String = "web") {
    guard let resources = Bundle.main.resourceURL else { return }
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Anton", isDirectory: true)
    try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)

    let process = Process()
    process.executableURL = resources.appendingPathComponent("bin/anton-bridge")
    var environment = ProcessInfo.processInfo.environment
    environment["ANTON_DSH_ROOT"] = resources.appendingPathComponent("deepseek-harness").path
    environment["ANTON_CONTEXT_PLUGIN_ROOT"] = resources
      .appendingPathComponent("c0ntext/deepseek-harness-plugin").path
    environment["ANTON_DSH_HOME"] = support.appendingPathComponent("dsh").path
    environment["ANTON_BRIDGE_CONFIG"] = support.appendingPathComponent("bridge.json").path
    environment["ANTON_NODE_BINARY"] = resources.appendingPathComponent("node/bin/node").path
    environment["ANTON_DSH_PROFILE"] = bridgeProfile
    // Pass the c0ntext API key so the plugin can authenticate with the engine
    if let apiKey = c0ntextApiKey {
      environment["ANTON_CONTEXT_API_KEY"] = apiKey
    }
    process.environment = environment
    // The bridge authorization key must never enter argv, environment or a log:
    // same-user processes can inspect those surfaces. The anonymous pipe is
    // written once by the native app and then closed, including on spawn error.
    var consentKey = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, consentKey.count, &consentKey) == errSecSuccess else {
      showError("Anton could not create its private consent channel.")
      return
    }
    let keyPipe = Pipe()
    process.standardInput = keyPipe
    let seed = Data(consentKey)
    let keyLine = seed.base64EncodedString() + "\n"
    let logURL = support.appendingPathComponent("bridge.log")
    // Append across launches: the output of the bridge that just died is the
    // only record of why it died, and a relaunch must not be what destroys it.
    // `createFile(atPath:contents:)` replaces an existing file, so creating it
    // unconditionally truncated the log on every launch and left the
    // `seekToEnd()` below with nothing to seek past. Entering recovery is
    // itself a relaunch, so that wiped the crash evidence moments before the
    // bridge spawned the repair agent whose first instruction is to read this
    // file — every automatic repair turn opened on an empty log.
    //
    // Rotating one generation at a size cap keeps an unbounded append from
    // growing the log without limit, while still leaving the previous
    // episode's tail on disk for the next diagnosis.
    let manager = FileManager.default
    if let size = try? manager.attributesOfItem(atPath: logURL.path)[.size] as? UInt64,
       size > 4 * 1024 * 1024 {
      let rotatedURL = support.appendingPathComponent("bridge.log.1")
      try? manager.removeItem(at: rotatedURL)
      try? manager.moveItem(at: logURL, to: rotatedURL)
    }
    if !manager.fileExists(atPath: logURL.path) {
      manager.createFile(atPath: logURL.path, contents: nil)
    }
    if let log = try? FileHandle(forWritingTo: logURL) {
      _ = try? log.seekToEnd()
      process.standardOutput = log
      process.standardError = log
    }
    process.terminationHandler = { [weak self] finished in
      DispatchQueue.main.async { self?.bridgeExited(finished) }
    }
    do {
      try process.run()
      defer { try? keyPipe.fileHandleForWriting.close() }
      keyPipe.fileHandleForWriting.write(Data(keyLine.utf8))
      nativeConsentPanel?.close()
      nativeConsentPanel = nil
      nativeConsentSeed = seed
      bridge = process
    } catch {
      nativeConsentSeed = nil
      try? keyPipe.fileHandleForWriting.close()
      showError("Anton could not start its local bridge: \(error.localizedDescription)")
    }
  }

  /// One reference from Anton's credentials document (`refs:` map, or the older
  /// flat `KEY: value` layout). Mirrors the bridge's reader; returns nil when
  /// the file or reference is absent or empty. The value is never logged.
  private func credentialRef(_ name: String, in file: URL) -> String? {
    guard let text = try? String(contentsOf: file, encoding: .utf8) else { return nil }
    let pattern = "^[ \\t]*" + NSRegularExpression.escapedPattern(for: name) + ":[ \\t]*(.*)$"
    guard let regex = try? NSRegularExpression(pattern: pattern, options: [.anchorsMatchLines]),
          let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
          let range = Range(match.range(at: 1), in: text) else { return nil }
    var value = text[range].trimmingCharacters(in: .whitespaces)
    if let quote = value.first, quote == "\"" || quote == "'", value.count >= 2, value.last == quote {
      value = String(value.dropFirst().dropLast()).trimmingCharacters(in: .whitespaces)
    } else if let hash = value.range(of: #"\s+#.*$"#, options: .regularExpression) {
      value.removeSubrange(hash)
      value = value.trimmingCharacters(in: .whitespaces)
    }
    return value.isEmpty ? nil : value
  }

  /// PID listening on `port`, found with `lsof` (the reliable way on macOS).
  /// Returns nil when nothing is listening or the lookup fails. The app's own
  /// PID and PID 1 are ignored: neither can be a stale engine we should kill.
  private func engineListenerPID(port: Int) -> Int32? {
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
    task.arguments = ["-nP", "-iTCP:\(port)", "-sTCP:LISTEN", "-t"]
    let output = Pipe()
    task.standardOutput = output
    task.standardError = Pipe()
    do {
      try task.run()
    } catch {
      NSLog("Anton: lsof lookup failed: \(error.localizedDescription)")
      return nil
    }
    let data = output.fileHandleForReading.readDataToEndOfFile()
    task.waitUntilExit()
    guard task.terminationStatus == 0,
          let text = String(data: data, encoding: .utf8) else { return nil }
    let ownPID = ProcessInfo.processInfo.processIdentifier
    for line in text.split(whereSeparator: { $0 == "\n" || $0 == "\r" }) {
      guard let pid = Int32(line.trimmingCharacters(in: .whitespaces)), pid > 1, pid != ownPID else { continue }
      return pid
    }
    return nil
  }

  /// Free `port` of any listener we do not own before starting our engine.
  /// A listener that is our current child is left alone. Returns false only
  /// when a foreign listener is still alive after SIGTERM and SIGKILL.
  @discardableResult
  private func terminateStaleEngineIfAny(port: Int) -> Bool {
    guard let pid = engineListenerPID(port: port) else { return true }
    // A process we own is already tracked; killing it behind c0ntextEngine's
    // back would orphan the handle and race its terminationHandler.
    if let owned = c0ntextEngine, owned.isRunning, owned.processIdentifier == pid {
      NSLog("Anton: port \(port) held by our engine (pid \(pid)) — keeping it")
      return true
    }
    NSLog("Anton: foreign listener on port \(port) (pid \(pid)) — terminating")
    kill(pid, SIGTERM)
    if waitForListenerGone(pid: pid, port: port, timeout: 3) { return true }
    guard engineListenerPID(port: port) == pid else { return true }
    // Bounded escalation: a stuck stale engine must not block our own launch.
    NSLog("Anton: stale engine pid \(pid) ignored SIGTERM — sending SIGKILL")
    kill(pid, SIGKILL)
    if waitForListenerGone(pid: pid, port: port, timeout: 1) { return true }
    let stillThere = engineListenerPID(port: port) == pid
    if stillThere {
      NSLog("Anton: ERROR — stale engine pid \(pid) still listening on port \(port) after SIGKILL")
    }
    return !stillThere
  }

  /// Poll briefly for the listener to disappear. Uses lsof rather than kill(0)
  /// so a zombie that still exists as a PID but has freed the port counts as
  /// gone — the port is what actually blocks our own bind.
  private func waitForListenerGone(pid: Int32, port: Int, timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      guard let current = engineListenerPID(port: port), current == pid else { return true }
      Thread.sleep(forTimeInterval: 0.1)
    }
    return engineListenerPID(port: port) != pid
  }

  /// Start the built-in c0ntext memory engine from the bundled c0ntext.app.
  /// The engine runs on loopback port 8090 with the user's data directory.
  private func launchC0ntextEngine() {
    guard let resources = Bundle.main.resourceURL else { return }
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Anton", isDirectory: true)
    try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)

    let engineURL = resources.appendingPathComponent("c0ntext/Contents/MacOS/c0ntext-engine")
    let dataDir = support.appendingPathComponent("c0ntext-go", isDirectory: true)
    let modelsDir = resources.appendingPathComponent("c0ntext/Contents/Resources/models", isDirectory: true)
    let configURL = dataDir.appendingPathComponent("engine-config.json")
    c0ntextConfigURL = configURL

    // Check if engine binary exists
    guard FileManager.default.isExecutableFile(atPath: engineURL.path) else {
      NSLog("Anton: c0ntext engine not found at \(engineURL.path)")
      return
    }

    // An unauthenticated /health 200 only proves something answers on 8090;
    // it does not prove we own it. Adopting such a listener leaves the app
    // with c0ntextEngine = nil and nothing to terminate at quit, which is how
    // a stale engine survived as an orphan. Clear any foreign listener first.
    guard terminateStaleEngineIfAny(port: 8090) else {
      NSLog("Anton: ERROR — could not free port 8090; c0ntext engine will not start")
      return
    }

    let process = Process()
    process.executableURL = engineURL
    process.arguments = [
      "-data", dataDir.path,
      "-addr", "127.0.0.1:8090",
      "-project", "c0ntext",
    ]
    // Add embed model if present
    let embedModel = modelsDir.appendingPathComponent("bge-small-en-v1.5", isDirectory: true)
    if FileManager.default.fileExists(atPath: embedModel.appendingPathComponent("model_quantized.onnx").path) {
      process.arguments?.append(contentsOf: ["-embed-model", embedModel.path])
    }
    // Add rerank model if present
    let rerankModel = modelsDir.appendingPathComponent("ms-marco-MiniLM-L-6-v2", isDirectory: true)
    if FileManager.default.fileExists(atPath: rerankModel.appendingPathComponent("model_quantized.onnx").path) {
      process.arguments?.append(contentsOf: ["-rerank-model", rerankModel.path])
    }

    var environment = ProcessInfo.processInfo.environment
    // Generate a random API key for this session (ctx_ prefix required by c0ntext engine)
    var apiKeyBytes = [UInt8](repeating: 0, count: 32)
    if SecRandomCopyBytes(kSecRandomDefault, apiKeyBytes.count, &apiKeyBytes) == errSecSuccess {
      let apiKey = "ctx_" + Data(apiKeyBytes).base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
      environment["C0NTEXT_API_KEY"] = apiKey
      c0ntextApiKey = apiKey
    }
    // Hosted embedding/rerank models (NVIDIA NIM) are enabled by the same key the
    // user already gave Anton for its NVIDIA provider; without one the engine
    // stays on its bundled local models. An existing environment value wins.
    if (environment["NVIDIA_API_KEY"] ?? "").isEmpty,
       let key = credentialRef("NVIDIA_API_KEY", in: support.appendingPathComponent("dsh/.credentials.yaml")) {
      environment["NVIDIA_API_KEY"] = key
    }
    // The optional config file holds model-provider choices only, never keys.
    if FileManager.default.fileExists(atPath: configURL.path) {
      environment["C0NTEXT_CONFIG_FILE"] = configURL.path
    }
    process.environment = environment

    // Log to the same support directory
    let logURL = support.appendingPathComponent("c0ntext.log")
    if let log = try? FileHandle(forWritingTo: logURL) {
      _ = try? log.seekToEnd()
      process.standardOutput = log
      process.standardError = log
    }

    process.terminationHandler = { [weak self] finished in
      DispatchQueue.main.async { self?.engineExited(finished) }
    }

    do {
      try process.run()
      c0ntextEngine = process
      engineLaunchTime = Date()
      NSLog("Anton: started c0ntext engine (pid \(process.processIdentifier))")
    } catch {
      showError("Anton could not start c0ntext engine: \(error.localizedDescription)")
    }
  }

  /// An engine Process exited. Relaunch unexpected deaths with bounded
  /// exponential backoff; planned stops, app shutdown and superseded handles
  /// stay down. `isCurrentEngine` excludes a process we deliberately swapped
  /// out in `restartEngineOnly` from being counted as a crash.
  private func engineExited(_ finished: Process) {
    let status = finished.terminationStatus
    let intentional = engineIntentionalStop
    let isCurrent = c0ntextEngine === finished
    let attempts = engineRestartAttempts
    let restart = shouldRestartEngine(appTerminating: appTerminating,
                                      intentionalStop: intentional,
                                      isCurrentEngine: isCurrent,
                                      attemptsUsed: attempts)
    NSLog("Anton: c0ntext engine exited with termination status \(status) (restart=\(restart), attempts=\(attempts))")
    if isCurrent {
      c0ntextEngine = nil
      engineLaunchTime = nil
    }
    guard restart else { return }
    let nextAttempt = attempts + 1
    engineRestartAttempts = nextAttempt
    let delay = engineRestartBackoff(attempt: nextAttempt)
    NSLog("Anton: c0ntext engine died unexpectedly — restart \(nextAttempt)/3 in \(Int(delay))s")
    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
      guard let self, !self.appTerminating else { return }
      self.launchC0ntextEngine()
    }
  }

  /// An engine that has stayed up for a minute has recovered; forgetting its
  /// crash budget lets a future, unrelated crash get a full set of retries.
  private func resetEngineBackoffIfStable() {
    guard engineRestartAttempts > 0, let launched = engineLaunchTime,
          Date().timeIntervalSince(launched) >= 60 else { return }
    engineRestartAttempts = 0
  }

  /// The bridge died on its own: relaunch it on the same profile, escalating
  /// to recovery after repeated rapid deaths.
  ///
  /// Identity, not a flag, decides whether this death is ours to act on.
  /// `Process.terminate()` is asynchronous, so a deliberate swap's handler
  /// lands well after `swapBridge` has already installed the replacement; a
  /// `terminatingBridge` flag cleared synchronously is always back to `false`
  /// by then. Comparing against the current `bridge` makes a superseded
  /// process exit silently, which keeps a swap from being counted as a crash,
  /// from orphaning the live bridge's handle, and from racing a second
  /// instance onto the same port.
  private func bridgeExited(_ finished: Process) {
    guard !terminatingBridge, bridge === finished else { return }
    nativeConsentSeed = nil
    nativeConsentPanel?.close()
    nativeConsentPanel = nil
    bridge = nil
    let now = Date()
    bridgeDeaths.append(now)
    bridgeDeaths = recentBridgeDeaths(bridgeDeaths, now: now)
    if shouldEscalateOnBridgeDeath(count: bridgeDeaths.count, recoveryMode: recoveryMode) {
      enterRecovery()
      return
    }
    setHarnessState(.transitioning)
    // A bridge that dies on startup (port still held, bad profile) would
    // otherwise respawn as fast as the CPU allows. Back off on consecutive
    // deaths so the loop stays observable and the log stays readable.
    let delay = bridgeRestartBackoff(deathCount: bridgeDeaths.count)
    let profile = recoveryMode ? "recovery" : "web"
    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
      guard let self, self.bridge == nil, !self.terminatingBridge else { return }
      self.launchBridge(profile: profile)
    }
  }

  /// Last time the Anton window was opened, used to collapse bursts.
  private var lastOpenedAnton: Date?

  /// Show the Anton window, at most once every few seconds, reporting whether
  /// it was actually shown.
  ///
  /// Every automatic caller here is state-driven (a recovery episode reaching
  /// `.running`, a start/restart the bridge accepted), so a state machine that
  /// flaps would otherwise keep stealing focus. Callers that latch a "surface
  /// shown" flag must latch it on the returned value, or a throttled call
  /// would leave the flag set with no window on screen. Showing an existing
  /// window reloads it so it reflects the profile now being served.
  @discardableResult
  private func openAntonSurface() -> Bool {
    if !shouldOpenSurface(lastOpened: lastOpenedAnton, now: Date()) { return false }
    lastOpenedAnton = Date()
    showWindow(reload: true)
    return true
  }

  /// Menu target. A deliberate click is always honoured: the user asking for
  /// the window twice is not the flap the throttle exists to absorb.
  @objc private func openAnton() {
    lastOpenedAnton = Date()
    showWindow(reload: false)
  }

  /// Menu target: the current page in the default browser, as before the
  /// native window existed.
  @objc private func openInBrowser() {
    NSWorkspace.shared.open(windowController.isVisible ? windowController.currentURL : bridgeURL)
  }

  @objc private func reloadWindow() {
    windowController.reload()
  }

  @objc private func printWindow() {
    windowController.printPage()
  }

  /// While the window is open Anton is a regular app (Dock icon, main menu,
  /// Cmd+Tab); when it closes Anton returns to menu-bar-only presentation.
  private func showWindow(reload: Bool) {
    let wasVisible = windowController.isVisible
    NSApp.setActivationPolicy(.regular)
    windowController.show()
    if reload && wasVisible { windowController.reload() }
  }

  private func windowDidClose() {
    NSApp.setActivationPolicy(.accessory)
  }

  /// Dock icon click with no visible window reopens it.
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag { openAnton() }
    return true
  }

  /// Closing the window keeps the bridge, menu-bar item, and watchdog running.
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    false
  }

  @objc private func startHarness() {
    userStopped = false
    requestHarness("start", successState: .running, openAfterSuccess: true)
  }

  @objc private func stopHarness() {
    userStopped = true
    requestHarness("stop", successState: .stopped)
  }

  /// Restart the Harness through the bridge, matching `anton status`.
  /// The tray and bridge remain alive while the managed Harness child is
  /// replaced, so every normal runtime restart uses the same path.
  @objc private func restartAnton() {
    userStopped = false
    requestHarness("restart", successState: .running, openAfterSuccess: true)
  }

  private func requestHarness(_ action: String, successState: HarnessState, openAfterSuccess: Bool = false) {
    setHarnessState(.transitioning)
    var request = URLRequest(url: bridgeURL.appendingPathComponent("bridge/api/harness/\(action)"))
    request.httpMethod = "POST"
    URLSession.shared.dataTask(with: request) { [weak self] _, response, _ in
      DispatchQueue.main.async {
        guard let self else { return }
        guard let response = response as? HTTPURLResponse, (200..<300).contains(response.statusCode) else {
          self.refreshHarnessState()
          return
        }
        self.setHarnessState(successState)
        self.refreshHarnessState()
        if openAfterSuccess {
          // A menu always dismisses after its action. Opening the browser only
          // after the bridge accepted the health-checked start makes Start
          // Harness feel like a real launch rather than a transient icon flash.
          self.openAntonSurface()
        }
      }
    }.resume()
  }

  @objc private func openBridgeLog() {
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Anton/bridge.log")
    NSWorkspace.shared.open(support)
  }

  /// In recovery mode, watch the bridge's repair turn: when it completes,
  /// swap back onto the main profile automatically — the loop closes without
  /// a human. A failed turn stays in recovery for the user to take over.
  private func pollRecoveryState() {
    guard recoveryMode else { return }
    let stateURL = bridgeURL.appendingPathComponent("bridge/api/recovery/state")
    URLSession.shared.dataTask(with: stateURL) { [weak self] data, response, _ in
      guard let self, let data, let response = response as? HTTPURLResponse,
            (200..<300).contains(response.statusCode) else { return }
      guard let state = try? JSONDecoder().decode(RecoveryState.self, from: data) else { return }
      DispatchQueue.main.async {
        if state.repair == "done" && self.recoveryMode { self.exitRecovery() }
      }
    }.resume()
  }

  private func beginStatusPolling() {
    refreshHarnessState()
    pollTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
      self?.resetEngineBackoffIfStable()
      self?.refreshHarnessState()
      self?.pollRecoveryState()
      self?.pollNotifications()
      self?.pollNativeConsent()
      self?.pollEngineRestartRequest()
    }
  }

  /// Polling carries a one-use HMAC over a fresh nonce. Browser requests,
  /// including same-origin loopback traffic, cannot dequeue a challenge.
  private func pollNativeConsent() {
    guard !recoveryMode, !nativeConsentPolling, let seed = nativeConsentSeed, let activeBridge = bridge else { return }
    if nativeConsentExpiresAt > 0, Int64(Date().timeIntervalSince1970 * 1000) >= nativeConsentExpiresAt {
      nativeConsentPanel?.close()
      nativeConsentPanel = nil
      nativeConsentExpiresAt = 0
    }
    let timestamp = String(Int64(Date().timeIntervalSince1970 * 1000))
    var nonceBytes = [UInt8](repeating: 0, count: 16)
    guard SecRandomCopyBytes(kSecRandomDefault, nonceBytes.count, &nonceBytes) == errSecSuccess else { return }
    let nonce = nonceBytes.map { String(format: "%02x", $0) }.joined()
    guard let mac = NativeConsentCode.mac(seed: seed, fields: ["antonmail-native-poll-v1", timestamp, nonce]) else { return }
    var request = URLRequest(url: bridgeURL.appendingPathComponent("bridge/api/mail/native-pending"))
    request.timeoutInterval = 5
    request.setValue(timestamp, forHTTPHeaderField: "x-anton-mail-time")
    request.setValue(nonce, forHTTPHeaderField: "x-anton-mail-nonce")
    request.setValue(mac, forHTTPHeaderField: "x-anton-mail-mac")
    nativeConsentPolling = true
    URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
      DispatchQueue.main.async {
        guard let self else { return }
        self.nativeConsentPolling = false
        guard self.bridge === activeBridge, self.nativeConsentSeed == seed,
              let response = response as? HTTPURLResponse, response.statusCode == 200,
              let data, data.count <= 2048,
              let challenge = try? JSONDecoder().decode(NativeConsentChallenge.self, from: data) else { return }
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        guard challenge.expiresAt > now, challenge.expiresAt <= now + 90_000,
              challenge.summary.utf8.count <= 512,
              let code = NativeConsentCode.derive(seed: seed, challenge: challenge) else { return }
        self.nativeConsentPanel?.close()
        let panel = NativeConsentPanel(challenge: challenge, code: code)
        self.nativeConsentPanel = panel
        self.nativeConsentExpiresAt = challenge.expiresAt
        panel.orderFrontRegardless()
      }
    }.resume()
  }

  /// The bridge flips a one-shot flag on POST /bridge/api/engine/restart. This
  /// app owns the engine Process, so it polls the flag and restarts only the
  /// engine — bridge, Harness and window stay untouched. A 2s debounce folds a
  /// burst of settings saves into a single restart.
  private struct RestartFlag: Decodable { let requested: Bool }

  private func pollEngineRestartRequest() {
    let url = bridgeURL.appendingPathComponent("bridge/api/engine/restart-requested")
    URLSession.shared.dataTask(with: url) { [weak self] data, response, _ in
      guard let self, let data, let response = response as? HTTPURLResponse,
            (200..<300).contains(response.statusCode),
            let flag = try? JSONDecoder().decode(RestartFlag.self, from: data) else { return }
      DispatchQueue.main.async {
        if flag.requested {
          if self.engineRestartDeadline == nil {
            self.engineRestartDeadline = Date().addingTimeInterval(2)
          }
        } else if self.engineRestartDeadline != nil {
          self.engineRestartDeadline = nil
          self.engineRestartSeen = false
        }
        if !self.engineRestartSeen, let deadline = self.engineRestartDeadline, Date() >= deadline {
          self.engineRestartSeen = true
          self.engineRestartDeadline = nil
          self.restartEngineOnly()
        }
      }
    }.resume()
  }

  /// Terminate and relaunch just the memory engine with the current config
  /// file. Works even when the handle is nil — for example after a crash the
  /// handler has already cleared — by clearing whatever still holds port 8090.
  private func restartEngineOnly() {
    guard !appTerminating else { return }
    engineIntentionalStop = true
    let engine = c0ntextEngine
    c0ntextEngine = nil
    engineLaunchTime = nil
    terminateChild(engine, label: "c0ntext engine")
    engineIntentionalStop = false
    // Port 8090 may still be held by an engine we did not own. Clear it before
    // launching, then reset the crash budget: this restart was user-requested.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
      guard let self, !self.appTerminating else { return }
      self.terminateStaleEngineIfAny(port: 8090)
      self.engineRestartAttempts = 0
      self.launchC0ntextEngine()
    }
  }

  /// Drain the bridge queue independently of the Harness window.
  private func pollNotifications() {
    guard !recoveryMode else { return }
    let url = bridgeURL.appendingPathComponent("bridge/api/notify/pending")
    URLSession.shared.dataTask(with: url) { [weak self] data, response, _ in
      guard let self, let data, let response = response as? HTTPURLResponse,
            (200..<300).contains(response.statusCode) else { return }
      guard let pending = try? JSONDecoder().decode(NotifyPending.self, from: data), !pending.notifications.isEmpty else { return }
      DispatchQueue.main.async {
        // Claim ids synchronously so overlapping poll cycles see each
        // other's claims; anything new is delivered, anything already
        // claimed is just acked off the queue.
        let claim = claimNotifications(pending.notifications.map(\.id), claimed: self.claimedNotificationIds)
        let fresh = pending.notifications.filter { claim.fresh.contains($0.id) }
        self.claimedNotificationIds = claim.claimed
        // Keep a bounded recent-id window for overlapping fetch and ack calls.
        self.recentNotificationIds.append(contentsOf: claim.fresh)
        if self.recentNotificationIds.count > 100 {
          let excess = self.recentNotificationIds.count - 100
          self.claimedNotificationIds.subtract(self.recentNotificationIds.prefix(excess))
          self.recentNotificationIds.removeFirst(excess)
        }
        self.ackNotifications(pending.notifications.map(\.id))
        guard self.notificationsEnabled else { return }
        let active = self.windowController.isActive
        for note in fresh where note.backgroundOnly != true || !active {
          let content = UNMutableNotificationContent()
          content.title = note.title
          content.body = note.body
          content.sound = .default
          content.userInfo = ["backgroundOnly": note.backgroundOnly == true]
          let request = UNNotificationRequest(identifier: note.id, content: content, trigger: nil)
          UNUserNotificationCenter.current().add(request) { error in
            if let error { NSLog("Anton: macOS notification failed: \(error.localizedDescription)") }
          }
        }
      }
    }.resume()
  }

  /// Ids already claimed for delivery or ack by a previous poll cycle.
  private var claimedNotificationIds = Set<String>()
  private var recentNotificationIds: [String] = []
  private let notificationPreference = "AntonDesktopNotificationsEnabled"
  private var authorizedBySystem = false

  private var notificationsEnabled: Bool {
    UserDefaults.standard.object(forKey: notificationPreference) as? Bool ?? authorizedBySystem
  }

  private func manageNotifications(_ enabled: Bool?, reply: @escaping (String) -> Void) {
    let center = UNUserNotificationCenter.current()
    if enabled == false {
      UserDefaults.standard.set(false, forKey: notificationPreference)
      center.removeAllPendingNotificationRequests()
      reply("off")
    } else if enabled == true {
      center.requestAuthorization(options: [.alert, .sound]) { granted, error in
        DispatchQueue.main.async {
          UserDefaults.standard.set(granted, forKey: self.notificationPreference)
          reply(error != nil ? "unavailable" : granted ? "on" : "denied")
        }
      }
    } else {
      center.getNotificationSettings { settings in
        DispatchQueue.main.async {
          if settings.authorizationStatus == .denied { reply("denied") }
          else { reply(self.notificationsEnabled ? "on" : "off") }
        }
      }
    }
  }

  private func ackNotifications(_ ids: [String]) {
    guard !ids.isEmpty, let payload = try? JSONSerialization.data(withJSONObject: ["ids": ids]) else { return }
    var request = URLRequest(url: bridgeURL.appendingPathComponent("bridge/api/notify/ack"))
    request.httpMethod = "POST"
    request.httpBody = payload
    request.setValue("application/json", forHTTPHeaderField: "content-type")
    URLSession.shared.dataTask(with: request).resume()
  }

  private lazy var notificationDelegate = NotificationDelegate(
    open: { [weak self] in self?.openAnton() },
    isActive: { [weak self] in self?.windowController.isActive ?? false }
  )

  private func refreshHarnessState() {
    let statusURL = bridgeURL.appendingPathComponent("bridge/api/status")
    URLSession.shared.dataTask(with: statusURL) { [weak self] data, response, _ in
      guard let self, let data, let response = response as? HTTPURLResponse,
            (200..<300).contains(response.statusCode), let status = try? JSONDecoder().decode(BridgeStatus.self, from: data) else {
        DispatchQueue.main.async {
          guard let self else { return }
          // One failed poll never flips a running Harness to stopped: the
          // bridge briefly drops connections while the Harness restarts.
          let outcome = applyPollFailure(state: self.harnessState, streak: self.consecutivePollFailures)
          self.consecutivePollFailures = outcome.failureStreak
          self.setHarnessState(outcome.state)
        }
        return
      }
      DispatchQueue.main.async {
        let outcome = applyPollSuccess(running: status.harness.running)
        self.consecutivePollFailures = outcome.failureStreak
        self.setHarnessState(outcome.state)
        self.evaluateEscalation()
      }
    }.resume()
  }

  /// Escalate to the recovery profile when the harness stays down longer than
  /// a deliberate stop explains. A user stop never escalates on its own; only
  /// a crash-looping harness or bridge does.
  private func evaluateEscalation() {
    let result = resolveEscalation(EscalationInput(
      state: harnessState, userStopped: userStopped, recoveryMode: recoveryMode,
      stoppedSince: stoppedSince, now: Date()))
    stoppedSince = result.stoppedSince
    if result.enterRecovery { enterRecovery() }
  }

  /// Swap the bridge onto the first-party-only recovery profile and open its
  /// web UI — the place where a broken main profile gets repaired.
  private func enterRecovery() {
    recoveryMode = true
    stoppedSince = nil
    recoveryUIOpened = false
    // The deaths that justified this escalation have been acted on. Leaving
    // them in the window would re-trigger the escalation the moment recovery
    // is left, which is what made recovery mode inescapable.
    bridgeDeaths.removeAll()
    swapBridge(profile: "recovery")
  }

  @objc private func exitRecovery() {
    recoveryMode = false
    userStopped = false
    stoppedSince = nil
    bridgeDeaths.removeAll()
    swapBridge(profile: "web")
  }

  /// Replace the running bridge with one on a different profile. The outgoing
  /// process is released before the replacement starts; its late
  /// `terminationHandler` is discarded by the identity guard in
  /// `bridgeExited(_:)` rather than by a flag that cannot outlive this call.
  private func swapBridge(profile: String) {
    nativeConsentPanel?.close()
    nativeConsentPanel = nil
    nativeConsentSeed = nil
    nativeConsentExpiresAt = 0
    bridge?.terminate()
    bridge = nil
    setHarnessState(.transitioning)
    launchBridge(profile: profile)
  }

  private func setHarnessState(_ state: HarnessState) {
    harnessState = state
    updatePresentation()
    if recoveryMode && state == .running && !recoveryUIOpened {
      recoveryUIOpened = openAntonSurface()
    }
  }

  /// The Anton graph mark: three linked nodes, the same glyph the web UI uses
  /// for the collapsed context-map toggle (viewBox 0 0 20 20). Drawn as a
  /// template image so the system tints it on light and dark menu bars.
  private func antonMarkImage() -> NSImage {
    let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { rect in
      let scale = rect.width / 20
      NSColor.black.set()
      let edges = NSBezierPath()
      edges.lineWidth = 1.6 * scale
      edges.lineCapStyle = .round
      edges.move(to: NSPoint(x: 6.8 * scale, y: 7.3 * scale))
      edges.line(to: NSPoint(x: 8.8 * scale, y: 11.6 * scale))
      edges.move(to: NSPoint(x: 12.8 * scale, y: 7 * scale))
      edges.line(to: NSPoint(x: 11.2 * scale, y: 11.4 * scale))
      edges.move(to: NSPoint(x: 7 * scale, y: 6.2 * scale))
      edges.line(to: NSPoint(x: 12.2 * scale, y: 6.2 * scale))
      edges.stroke()
      for (cx, cy, r) in [(5.0, 6.0, 2.2), (14.5, 5.5, 2.2), (10.0, 14.0, 2.5)] {
        NSBezierPath(ovalIn: NSRect(x: (cx - r) * scale, y: (cy - r) * scale, width: 2 * r * scale, height: 2 * r * scale)).fill()
      }
      return true
    }
    image.isTemplate = true
    return image
  }

  private func updatePresentation() {
    startItem?.isEnabled = harnessState == .stopped
    stopItem?.isEnabled = harnessState == .running
    restartItem?.isEnabled = harnessState != .transitioning
    recoveryItem?.isHidden = !recoveryMode
    let tint: NSColor?
    let background: NSColor
    let label: String
    switch harnessState {
    case .running:
      // Explicit state chip: white mark on a green rounded square; amber
      // while the recovery profile carries the surface.
      tint = .white
      background = recoveryMode ? .systemYellow : .systemGreen
      label = recoveryMode ? "Anton: recovery mode" : "Anton: Harness running"
    case .transitioning:
      tint = .white
      background = .systemOrange
      label = "Anton: Harness starting or stopping"
    case .stopped:
      // Stopped uses the default menu-bar styling: the template mark tinted
      // by the system, which stays legible on light and dark menu bars.
      tint = nil
      background = .clear
      label = "Anton: Harness stopped"
    }
    statusItem?.button?.image = antonMarkImage()
    statusItem?.button?.contentTintColor = tint
    statusItem?.button?.layer?.backgroundColor = background.cgColor
    statusItem?.button?.toolTip = label
  }

  func menuWillOpen(_ menu: NSMenu) {
    refreshLaunchAtLoginItem()
    refreshHarnessState()
  }

  /// Whether macOS will start Anton at login. `.requiresApproval` means the
  /// user registered it but still has to allow it in System Settings, so it
  /// is shown as off with a hint rather than as a working login item.
  private func refreshLaunchAtLoginItem() {
    let status = SMAppService.mainApp.status
    loginItem?.state = status == .enabled ? .on : .off
    loginItem?.toolTip = status == .requiresApproval
      ? "Allow Anton in System Settings > General > Login Items" : nil
  }

  @objc private func toggleLaunchAtLogin() {
    let service = SMAppService.mainApp
    do {
      if service.status == .enabled {
        try service.unregister()
      } else {
        try service.register()
        if service.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
      }
    } catch {
      showError("Anton could not change its login item: \(error.localizedDescription)")
    }
    refreshLaunchAtLoginItem()
  }

  @MainActor
  @objc private func toggleAutomaticUpdates() {
    updater.toggleAutomaticallyInstalls()
    automaticUpdateItem?.state = updater.automaticallyInstalls ? .on : .off
  }

  @MainActor
  private func makeUpdateCheckItem() -> NSMenuItem {
    let item = NSMenuItem(title: "Check for Updates…", action: #selector(AntonUpdater.checkNow), keyEquivalent: "")
    item.target = updater
    return item
  }

  @objc private func quitAnton() {
    NSApp.terminate(nil)
  }

  private func showError(_ message: String) {
    let alert = NSAlert()
    alert.messageText = "Anton"
    alert.informativeText = message
    alert.runModal()
  }

  @MainActor
  private func installMenu() {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    item.button?.toolTip = "Anton: checking Harness status"
    let menu = NSMenu()
    menu.delegate = self
    menu.autoenablesItems = false
    let open = NSMenuItem(title: "Open Anton", action: #selector(openAnton), keyEquivalent: "o")
    open.target = self
    menu.addItem(open)
    let browser = NSMenuItem(title: "Open in Browser", action: #selector(openInBrowser), keyEquivalent: "")
    browser.target = self
    menu.addItem(browser)
    let start = NSMenuItem(title: "Start Harness", action: #selector(startHarness), keyEquivalent: "s")
    start.target = self
    menu.addItem(start)
    let stop = NSMenuItem(title: "Stop Harness", action: #selector(stopHarness), keyEquivalent: "")
    stop.target = self
    menu.addItem(stop)
    let restart = NSMenuItem(title: "Restart", action: #selector(restartAnton), keyEquivalent: "r")
    restart.target = self
    menu.addItem(restart)
    let exitRecoveryItem = NSMenuItem(title: "Exit Recovery Mode", action: #selector(exitRecovery), keyEquivalent: "")
    exitRecoveryItem.target = self
    menu.addItem(exitRecoveryItem)
    recoveryItem = exitRecoveryItem
    let openLog = NSMenuItem(title: "Open bridge.log", action: #selector(openBridgeLog), keyEquivalent: "")
    openLog.target = self
    menu.addItem(openLog)
    let login = NSMenuItem(title: "Launch at Login", action: #selector(toggleLaunchAtLogin), keyEquivalent: "")
    login.target = self
    menu.addItem(login)
    loginItem = login
    menu.addItem(NSMenuItem.separator())
    menu.addItem(makeUpdateCheckItem())
    let automatic = NSMenuItem(title: "Install Updates Automatically", action: #selector(toggleAutomaticUpdates), keyEquivalent: "")
    automatic.target = self
    automatic.state = updater.automaticallyInstalls ? .on : .off
    automaticUpdateItem = automatic
    menu.addItem(automatic)
    menu.addItem(NSMenuItem.separator())
    let quit = NSMenuItem(title: "Quit Anton", action: #selector(quitAnton), keyEquivalent: "q")
    quit.target = self
    menu.addItem(quit)
    item.menu = menu
    item.button?.wantsLayer = true
    item.button?.layer?.cornerRadius = 8
    item.button?.layer?.masksToBounds = true
    statusItem = item
    startItem = start
    stopItem = stop
    restartItem = restart
    updatePresentation()
  }

  /// The application menu bar shown while the window is open. It supplies
  /// Cmd+Q, Cmd+W, editing shortcuts (copy, paste, select all, undo) for the
  /// web view, and reload. Quit uses the same path as the menu-bar item.
  @MainActor
  private func installMainMenu() {
    let main = NSMenu()

    let appMenu = NSMenu(title: "Anton")
    let browser = NSMenuItem(title: "Open in Browser", action: #selector(openInBrowser), keyEquivalent: "")
    browser.target = self
    appMenu.addItem(browser)
    appMenu.addItem(makeUpdateCheckItem())
    appMenu.addItem(NSMenuItem.separator())
    appMenu.addItem(NSMenuItem(title: "Hide Anton", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"))
    let hideOthers = NSMenuItem(title: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
    hideOthers.keyEquivalentModifierMask = [.command, .option]
    appMenu.addItem(hideOthers)
    appMenu.addItem(NSMenuItem.separator())
    let quit = NSMenuItem(title: "Quit Anton", action: #selector(quitAnton), keyEquivalent: "q")
    quit.target = self
    appMenu.addItem(quit)
    addSubmenu(appMenu, to: main)

    let file = NSMenu(title: "File")
    let print = NSMenuItem(title: "Print…", action: #selector(printWindow), keyEquivalent: "p")
    print.target = self
    file.addItem(print)
    addSubmenu(file, to: main)

    let edit = NSMenu(title: "Edit")
    edit.addItem(NSMenuItem(title: "Undo", action: Selector(("undo:")), keyEquivalent: "z"))
    let redo = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
    redo.keyEquivalentModifierMask = [.command, .shift]
    edit.addItem(redo)
    edit.addItem(NSMenuItem.separator())
    edit.addItem(NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
    edit.addItem(NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
    edit.addItem(NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
    edit.addItem(NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
    addSubmenu(edit, to: main)

    let view = NSMenu(title: "View")
    let reload = NSMenuItem(title: "Reload", action: #selector(reloadWindow), keyEquivalent: "r")
    reload.target = self
    view.addItem(reload)
    let fullScreen = NSMenuItem(title: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
    fullScreen.keyEquivalentModifierMask = [.command, .control]
    view.addItem(fullScreen)
    addSubmenu(view, to: main)

    let window = NSMenu(title: "Window")
    window.addItem(NSMenuItem(title: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))
    window.addItem(NSMenuItem(title: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"))
    window.addItem(NSMenuItem(title: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: ""))
    addSubmenu(window, to: main)
    NSApp.windowsMenu = window

    NSApp.mainMenu = main
  }

  private func addSubmenu(_ submenu: NSMenu, to menu: NSMenu) {
    let item = NSMenuItem(title: submenu.title, action: nil, keyEquivalent: "")
    item.submenu = submenu
    menu.addItem(item)
  }
}

final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
  private let open: () -> Void
  private let isActive: () -> Bool

  init(open: @escaping () -> Void, isActive: @escaping () -> Bool) {
    self.open = open
    self.isActive = isActive
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter,
                              willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
    let backgroundOnly = notification.request.content.userInfo["backgroundOnly"] as? Bool == true
    return await MainActor.run { backgroundOnly && isActive() ? [] : [.banner, .sound, .list] }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                              withCompletionHandler completionHandler: @escaping () -> Void) {
    DispatchQueue.main.async {
      if response.actionIdentifier == UNNotificationDefaultActionIdentifier { self.open() }
      completionHandler()
    }
  }
}

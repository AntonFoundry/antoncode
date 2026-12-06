import Cocoa
import WebKit

/// The native Anton window: the bridge's Web UI in a WKWebView.
///
/// The window shows only pages served by the bridge origin. A navigation to
/// any other origin opens in the default browser and never replaces the Anton
/// page. `window.open` to the bridge origin, an initially blank page, or a
/// known sign-in host opens a child sign-in window that keeps
/// `window.opener`; any other popup opens in the default browser. Size and
/// position persist through the frame autosave name. Closing the window keeps
/// the bridge, menu-bar item, and watchdog running; the app returns to
/// accessory (menu-bar only) presentation.
///
/// Sign-in: the window uses the app's persistent default website data store.
/// The first visit to the bridge root carries no session cookie, so the bridge
/// retries it with the Harness launch token and relays the `HttpOnly;
/// SameSite=Strict` session cookie, which WebKit stores for later requests.
/// That cookie is not `Secure` over loopback HTTP, so WebKit accepts it.
final class AntonWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate,
  WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
  private let origin: URL
  private var window: NSWindow?
  private var webView: WKWebView?
  /// Open sign-in windows, retained until they close.
  private var popups: [PopupWindow] = []
  private var sidebarBrowsers: [String: NativeSidebarBrowser] = [:]
  private var notificationInboxVisible = false
  /// Hosts whose `window.open` sign-in flows stay in a child window so the
  /// opener page receives their result. Matched exactly or as a subdomain.
  private let signInHosts = [
    "accounts.google.com", "github.com", "login.microsoftonline.com", "login.live.com",
    "appleid.apple.com", "auth.openai.com", "claude.ai", "console.anthropic.com",
  ]
  /// Called when the window closes so the app can leave Dock presentation.
  var onClose: (() -> Void)?
  /// Read or update the macOS notification preference for the trusted main frame.
  var manageNotifications: ((Bool?, @escaping (String) -> Void) -> Void)?

  init(origin: URL) {
    self.origin = origin
  }

  var isVisible: Bool { window?.isVisible ?? false }
  var isActive: Bool { NSApp.isActive && window?.isKeyWindow == true }

  /// Show the window, creating it and loading the bridge root on first use.
  /// An existing window is brought forward without reloading its page.
  func show() {
    if window == nil { createWindow() }
    if webView?.url == nil { load(origin) }
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  /// Reload the current page, or the bridge root when none has loaded.
  func reload() {
    guard let webView else { return }
    if webView.url == nil { load(origin) } else { webView.reload() }
  }

  /// The page currently shown, for "Open in Browser".
  var currentURL: URL {
    if let url = webView?.url, isBridgeOrigin(url) { return url }
    return origin
  }

  /// Print the current page through the standard macOS print panel.
  func printPage() {
    guard let webView, let window else { return }
    let operation = webView.printOperation(with: NSPrintInfo.shared)
    operation.view?.frame = webView.bounds
    operation.runModal(for: window, delegate: nil, didRun: nil, contextInfo: nil)
  }

  private func load(_ url: URL) {
    webView?.load(URLRequest(url: url))
  }

  private func createWindow() {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .default()
    configuration.userContentController.add(self, name: "antonNativeBrowser")
    configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "antonNotifications")
    let desktopScript = WKUserScript(
      source: Self.nativeBrowserBootstrap,
      injectionTime: .atDocumentStart,
      forMainFrameOnly: true
    )
    configuration.userContentController.addUserScript(desktopScript)
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.navigationDelegate = self
    view.uiDelegate = self
    view.allowsBackForwardNavigationGestures = true
    if #available(macOS 13.3, *) {
      view.isInspectable = true
    }
    let frame = NSRect(x: 0, y: 0, width: 1280, height: 820)
    let window = AntonMainWindow(contentRect: frame,
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
    window.title = "Anton"
    window.minSize = NSSize(width: 640, height: 420)
    window.isReleasedWhenClosed = false
    window.contentView = view
    window.onGuestPointerDown = { [weak self, weak view] event in
      guard let self, let view, let container = view.superview,
            let hit = view.hitTest(container.convert(event.locationInWindow, from: nil)) else { return }
      for browser in self.sidebarBrowsers.values {
        if browser.activate(ifHit: hit) { return }
      }
    }
    window.onGuestKeyDown = { [weak self, weak window] event in
      guard let self, let responder = window?.firstResponder as? NSView else { return false }
      return self.sidebarBrowsers.values.contains { $0.handleShortcut(event, responder: responder) }
    }
    window.delegate = self
    window.tabbingMode = .disallowed
    // A saved frame wins; otherwise the window opens centred.
    if !window.setFrameUsingName("AntonMainWindow") { window.center() }
    window.setFrameAutosaveName("AntonMainWindow")
    self.window = window
    self.webView = view
  }

  private static let nativeBrowserBootstrap = #"""
  (() => {
    const listeners = new Map();
    const post = (op, id, value = {}) => webkit.messageHandlers.antonNativeBrowser.postMessage({op, id, ...value});
    const bridge = {
      place: (id, bounds) => post('place', id, {bounds}), hide: id => post('hide', id),
      navigate: (id, url) => post('navigate', id, {url}), back: id => post('back', id),
      forward: id => post('forward', id), reload: id => post('reload', id),
      focus: id => post('focus', id),
      release: async id => { listeners.delete(id); post('release', id); },
      subscribe: (id, listener) => { listeners.set(id, listener); return () => listeners.delete(id); },
    };
    globalThis.__antonNativeBrowserEvent = (id, event) => listeners.get(id)?.(event);
    const notifications = {
      status: () => webkit.messageHandlers.antonNotifications.postMessage({}),
      setEnabled: enabled => webkit.messageHandlers.antonNotifications.postMessage({enabled}),
      setInboxVisible: visible => webkit.messageHandlers.antonNotifications.postMessage({inboxVisible: visible}),
    };
    Object.defineProperty(globalThis, 'dshDesktop', {
      value: { protocolVersion: 1, nativeBrowser: bridge, notifications }, writable: false, configurable: false,
    });
  })();
  """#

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                             replyHandler: @escaping (Any?, String?) -> Void) {
    guard message.name == "antonNotifications", message.frameInfo.isMainFrame,
          let url = message.frameInfo.request.url, url.scheme == origin.scheme, isBridgeOrigin(url),
          let body = message.body as? [String: Any], let manageNotifications else {
      replyHandler(nil, "Desktop notification settings are unavailable.")
      return
    }
    if let visible = body["inboxVisible"] as? Bool {
      setNotificationInboxVisible(visible)
      replyHandler(nil, nil)
      return
    }
    if body["enabled"] != nil && !(body["enabled"] is Bool) {
      replyHandler(nil, "Invalid desktop notification preference.")
      return
    }
    manageNotifications(body["enabled"] as? Bool) { replyHandler($0, nil) }
  }

  private func setNotificationInboxVisible(_ visible: Bool) {
    notificationInboxVisible = visible
    for browser in sidebarBrowsers.values { browser.setOccluded(visible) }
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.name == "antonNativeBrowser", message.frameInfo.isMainFrame,
          let frameURL = message.frameInfo.request.url, frameURL.scheme == origin.scheme, isBridgeOrigin(frameURL),
          let body = message.body as? [String: Any], let op = body["op"] as? String,
          let id = body["id"] as? String, let root = webView else { return }
    if op == "release" { sidebarBrowsers.removeValue(forKey: id)?.close(); return }
    if op == "hide" { sidebarBrowsers[id]?.hide(); return }
    if op == "focus" { sidebarBrowsers[id]?.focus(); return }
    let browser = sidebarBrowsers[id] ?? {
      let value = NativeSidebarBrowser(id: id, parent: root, emit: { [weak self] id, event in self?.emitBrowser(id, event) })
      value.setOccluded(notificationInboxVisible)
      sidebarBrowsers[id] = value
      return value
    }()
    switch op {
    case "place": if let bounds = body["bounds"] as? [String: Any] { browser.place(bounds) }
    case "navigate": if let url = body["url"] as? String { browser.navigate(url) }
    case "back": browser.webView.goBack()
    case "forward": browser.webView.goForward()
    case "reload": browser.webView.reload()
    default: break
    }
  }

  private func emitBrowser(_ id: String, _ event: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: [id, event]),
          let arguments = String(data: data, encoding: .utf8) else { return }
    webView?.evaluateJavaScript("globalThis.__antonNativeBrowserEvent?.(...\(arguments))")
  }

  func windowWillClose(_ notification: Notification) {
    sidebarBrowsers.values.forEach { $0.close() }
    sidebarBrowsers.removeAll()
    onClose?()
  }

  private func isBridgeOrigin(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased() else { return false }
    if scheme == "about" || scheme == "blob" || scheme == "data" { return true }
    return scheme == origin.scheme && url.host?.lowercased() == origin.host?.lowercased() && url.port == origin.port
  }

  private func isSignInHost(_ url: URL) -> Bool {
    guard url.scheme?.lowercased() == "https", let host = url.host?.lowercased() else { return false }
    return signInHosts.contains { host == $0 || host.hasSuffix("." + $0) }
  }

  private func openExternally(_ url: URL) {
    guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return }
    NSWorkspace.shared.open(url)
  }

  // MARK: WKNavigationDelegate

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    setNotificationInboxVisible(false)
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
               decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
    guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
    if navigationAction.shouldPerformDownload { return decisionHandler(.download) }
    // Subframes keep their own content; only the top-level page is guarded.
    if navigationAction.targetFrame?.isMainFrame == false || isBridgeOrigin(url) {
      return decisionHandler(.allow)
    }
    openExternally(url)
    decisionHandler(.cancel)
  }

  /// Responses WebKit cannot display, or marked as attachments, become downloads.
  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
               decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
    let disposition = (navigationResponse.response as? HTTPURLResponse)?
      .value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
    if !navigationResponse.canShowMIMEType || disposition.hasPrefix("attachment") {
      return decisionHandler(.download)
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
    download.delegate = self
  }

  func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
    download.delegate = self
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    showUnavailable(error)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    webView.reload()
  }

  /// The bridge is still starting or has stopped: show a retrying page rather
  /// than a blank window. The page retries the bridge root every two seconds.
  private func showUnavailable(_ error: Error) {
    // Only an unreachable bridge shows this page. Downloads and cancelled
    // loads also fail provisional navigation and must keep the current page.
    let nsError = error as NSError
    let unreachable = [NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost,
                       NSURLErrorTimedOut, NSURLErrorNotConnectedToInternet]
    guard nsError.domain == NSURLErrorDomain, unreachable.contains(nsError.code) else { return }
    let target = origin.absoluteString
    let html = """
    <!doctype html><meta charset="utf-8"><title>Anton</title>
    <style>body{font:14px -apple-system,sans-serif;color:#666;display:grid;place-items:center;height:100vh;margin:0}
    @media (prefers-color-scheme:dark){body{background:#1e1e1e;color:#aaa}}</style>
    <p>Anton is starting…</p>
    <script>setTimeout(()=>location.replace(\(jsonString(target))),2000)</script>
    """
    webView?.loadHTMLString(html, baseURL: origin)
  }

  private func jsonString(_ value: String) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: [value]),
          let text = String(data: data, encoding: .utf8) else { return "\"\"" }
    return String(text.dropFirst().dropLast())
  }

  // MARK: WKUIDelegate

  /// `window.open` and `target="_blank"`. A popup to the bridge origin, a
  /// blank page that a script navigates itself, or a known sign-in host opens
  /// in a child window, so the opener page keeps its `window.opener` link and
  /// receives the sign-in result. Any other link opens in the default browser.
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
               for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    let url = navigationAction.request.url
    let blank = url == nil || url?.absoluteString.isEmpty == true || url?.absoluteString == "about:blank"
    guard blank || url.map({ isBridgeOrigin($0) || isSignInHost($0) }) == true else {
      if let url { openExternally(url) }
      return nil
    }
    let popup = PopupWindow(configuration: configuration, features: windowFeatures, parent: window)
    popup.webView.uiDelegate = self
    popup.onClose = { [weak self, weak popup] in self?.popups.removeAll { $0 === popup } }
    popups.append(popup)
    popup.show()
    return popup.webView
  }

  /// `window.close()` from a sign-in window closes it.
  func webViewDidClose(_ webView: WKWebView) {
    popups.first { $0.webView === webView }?.close()
  }

  func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
               defaultText: String?, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping @MainActor (String?) -> Void) {
    let alert = NSAlert()
    alert.messageText = "Anton"
    alert.informativeText = prompt
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
    field.stringValue = defaultText ?? ""
    alert.accessoryView = field
    alert.window.initialFirstResponder = field
    completionHandler(alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil)
  }

  /// Camera and microphone: only the bridge origin may ask, and the user
  /// decides each request. macOS then shows its own system permission prompt
  /// the first time Anton uses the device.
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
               initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
               decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
    guard origin.protocol == self.origin.scheme, origin.host == self.origin.host,
          origin.port == (self.origin.port ?? 0) else { return decisionHandler(.deny) }
    let device: String
    switch type {
    case .camera: device = "camera"
    case .microphone: device = "microphone"
    case .cameraAndMicrophone: device = "camera and microphone"
    @unknown default: device = "media devices"
    }
    let alert = NSAlert()
    alert.messageText = "Allow Anton to use your \(device)?"
    alert.addButton(withTitle: "Allow")
    alert.addButton(withTitle: "Don’t Allow")
    decisionHandler(alert.runModal() == .alertFirstButtonReturn ? .grant : .deny)
  }

  // MARK: WKDownloadDelegate

  /// Ask where to save each download; cancelling the panel cancels it.
  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                suggestedFilename: String, completionHandler: @escaping @MainActor (URL?) -> Void) {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = suggestedFilename
    panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
    panel.canCreateDirectories = true
    let finish: (NSApplication.ModalResponse) -> Void = { response in
      guard response == .OK, let url = panel.url else { return completionHandler(nil) }
      // WebKit refuses to overwrite; the panel already confirmed replacement.
      try? FileManager.default.removeItem(at: url)
      completionHandler(url)
    }
    if let window { panel.beginSheetModal(for: window, completionHandler: finish) } else { finish(panel.runModal()) }
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
    let alert = NSAlert()
    alert.messageText = "Download failed"
    alert.informativeText = error.localizedDescription
    alert.runModal()
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
               initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) {
    let alert = NSAlert()
    alert.messageText = "Anton"
    alert.informativeText = message
    alert.runModal()
    completionHandler()
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
               initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
    let alert = NSAlert()
    alert.messageText = "Anton"
    alert.informativeText = message
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    completionHandler(alert.runModal() == .alertFirstButtonReturn)
  }

  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
               initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.canChooseDirectories = parameters.allowsDirectories
    panel.canChooseFiles = true
    if let window {
      panel.beginSheetModal(for: window) { response in
        completionHandler(response == .OK ? panel.urls : nil)
      }
    } else {
      completionHandler(panel.runModal() == .OK ? panel.urls : nil)
    }
  }
}

private final class AntonMainWindow: NSWindow {
  var onGuestPointerDown: ((NSEvent) -> Void)?
  var onGuestKeyDown: ((NSEvent) -> Bool)?

  override func sendEvent(_ event: NSEvent) {
    switch event.type {
    case .leftMouseDown, .rightMouseDown, .otherMouseDown:
      onGuestPointerDown?(event)
    case .keyDown:
      if onGuestKeyDown?(event) == true { return }
    default:
      break
    }
    super.sendEvent(event)
  }
}

/// A sign-in window opened by `window.open`. It must use the configuration
/// WebKit passes in, which links it to the opener page. Navigation inside it is
/// unrestricted because sign-in flows redirect across identity providers.
final class PopupWindow: NSObject, NSWindowDelegate {
  let webView: WKWebView
  private let window: NSWindow
  var onClose: (() -> Void)?

  init(configuration: WKWebViewConfiguration, features: WKWindowFeatures, parent: NSWindow?) {
    webView = WKWebView(frame: .zero, configuration: configuration)
    let width = features.width.map { CGFloat($0.doubleValue) } ?? 520
    let height = features.height.map { CGFloat($0.doubleValue) } ?? 680
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: height),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable],
                      backing: .buffered, defer: false)
    super.init()
    window.title = "Sign in"
    window.isReleasedWhenClosed = false
    window.tabbingMode = .disallowed
    window.contentView = webView
    window.delegate = self
    if let parent {
      let origin = NSPoint(x: parent.frame.midX - width / 2, y: parent.frame.midY - height / 2)
      window.setFrameOrigin(origin)
    } else {
      window.center()
    }
  }

  func show() {
    window.makeKeyAndOrderFront(nil)
  }

  func close() {
    window.close()
  }

  func windowWillClose(_ notification: Notification) {
    onClose?()
  }
}

import Cocoa
import WebKit

/// The native Anton window: the bridge's Web UI in a WKWebView.
///
/// The window shows only pages served by the bridge origin. A navigation or
/// `window.open` to any other origin opens in the default browser and never
/// replaces the Anton page. Size and position persist through the frame
/// autosave name. Closing the window keeps the bridge, menu-bar item, and
/// watchdog running; the app returns to accessory (menu-bar only) presentation.
final class AntonWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
  private let origin: URL
  private var window: NSWindow?
  private var webView: WKWebView?
  /// Called when the window closes so the app can leave Dock presentation.
  var onClose: (() -> Void)?

  init(origin: URL) {
    self.origin = origin
  }

  var isVisible: Bool { window?.isVisible ?? false }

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

  private func load(_ url: URL) {
    webView?.load(URLRequest(url: url))
  }

  private func createWindow() {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .default()
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.navigationDelegate = self
    view.uiDelegate = self
    view.allowsBackForwardNavigationGestures = true
    if #available(macOS 13.3, *) {
      view.isInspectable = true
    }
    let frame = NSRect(x: 0, y: 0, width: 1280, height: 820)
    let window = NSWindow(contentRect: frame,
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
    window.title = "Anton"
    window.minSize = NSSize(width: 640, height: 420)
    window.isReleasedWhenClosed = false
    window.contentView = view
    window.delegate = self
    window.tabbingMode = .disallowed
    // A saved frame wins; otherwise the window opens centred.
    if !window.setFrameUsingName("AntonMainWindow") { window.center() }
    window.setFrameAutosaveName("AntonMainWindow")
    self.window = window
    self.webView = view
  }

  func windowWillClose(_ notification: Notification) {
    onClose?()
  }

  private func isBridgeOrigin(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased() else { return false }
    if scheme == "about" || scheme == "blob" || scheme == "data" { return true }
    return scheme == origin.scheme && url.host?.lowercased() == origin.host?.lowercased() && url.port == origin.port
  }

  private func openExternally(_ url: URL) {
    guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return }
    NSWorkspace.shared.open(url)
  }

  // MARK: WKNavigationDelegate

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
               decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
    guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
    // Subframes keep their own content; only the top-level page is guarded.
    if navigationAction.targetFrame?.isMainFrame == false || isBridgeOrigin(url) {
      return decisionHandler(.allow)
    }
    openExternally(url)
    decisionHandler(.cancel)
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
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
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

  /// `window.open` and `target="_blank"`: bridge pages load in this window,
  /// everything else opens in the default browser. No second web view is
  /// created, so pages cannot hold a handle to a popup.
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
               for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    guard let url = navigationAction.request.url else { return nil }
    if isBridgeOrigin(url) { webView.load(navigationAction.request) } else { openExternally(url) }
    return nil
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

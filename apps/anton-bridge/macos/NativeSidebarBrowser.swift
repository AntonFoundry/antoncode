import Cocoa
import WebKit

/// A top-level WKWebView overlaid on the main Anton WebView's Sidebar viewport.
final class NativeSidebarBrowser: NSObject, WKNavigationDelegate {
  let webView: WKWebView
  private let id: String
  private weak var parent: WKWebView?
  private let emit: (String, [String: Any]) -> Void
  private var bufferPrefixTime: TimeInterval?
  private var placed = false
  private var occluded = false

  init(id: String, parent: WKWebView, emit: @escaping (String, [String: Any]) -> Void) {
    self.id = id
    self.parent = parent
    self.emit = emit
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .default()
    webView = WKWebView(frame: .zero, configuration: config)
    super.init()
    webView.navigationDelegate = self
    webView.isHidden = true
    webView.allowsBackForwardNavigationGestures = true
    parent.addSubview(webView)
  }

  func place(_ value: [String: Any]) {
    guard let parent, let window = parent.window,
          let x = (value["x"] as? NSNumber)?.doubleValue,
          let y = (value["y"] as? NSNumber)?.doubleValue,
          let width = (value["width"] as? NSNumber)?.doubleValue,
          let height = (value["height"] as? NSNumber)?.doubleValue else { return }
    // WebKit puts the DOM viewport below the opaque title bar in a full-size
    // content view. The native guest's frame starts at the parent view's top.
    let layout = parent.convert(window.contentLayoutRect, from: nil)
    let topInset = max(0, layout.minY - parent.bounds.minY)
    webView.frame = NSRect(x: x, y: y + topInset, width: width, height: height)
    placed = width > 0 && height > 0
    webView.isHidden = !placed || occluded
  }

  func hide() {
    bufferPrefixTime = nil
    placed = false
    webView.isHidden = true
  }

  /// Hide the guest surface while the root's notification inbox covers it.
  func setOccluded(_ occluded: Bool) {
    self.occluded = occluded
    if occluded { bufferPrefixTime = nil }
    webView.isHidden = !placed || occluded
  }

  /// Give keyboard focus to an already presented guest.
  func focus() {
    if !webView.isHidden { webView.window?.makeFirstResponder(webView) }
  }

  /// Report a click in this guest without changing AppKit's first responder.
  func activate(ifHit hit: NSView) -> Bool {
    guard !webView.isHidden, hit === webView || hit.isDescendant(of: webView) else { return false }
    bufferPrefixTime = nil
    emit(id, ["kind": "activated"])
    return true
  }

  /// Forward Anton navigation chords only while this visible guest owns the keyboard.
  func handleShortcut(_ event: NSEvent, responder: NSView) -> Bool {
    guard !webView.isHidden, responder === webView || responder.isDescendant(of: webView) else { return false }
    let modifiers = event.modifierFlags.intersection([.control, .shift, .command, .option])
    let key = event.charactersIgnoringModifiers?.lowercased()
    let prefix = bufferPrefixTime
    bufferPrefixTime = nil
    let command: String
    if event.keyCode == 48 && (modifiers == .control || modifiers == [.control, .shift]) {
      command = modifiers.contains(.shift) ? "previous-tab" : "next-tab"
    } else if event.keyCode == 7 && modifiers == .option {
      command = "m-x"
    } else if modifiers == .control && key == "x" {
      bufferPrefixTime = event.timestamp
      return true
    } else if modifiers.isEmpty, let prefix, event.timestamp - prefix < 2 {
      switch key {
      case "b": command = "switch-buffer"
      case "w": command = "switch-workspace"
      default: return false
      }
    } else {
      return false
    }
    emit(id, ["kind": "shortcut", "command": command])
    return true
  }

  func navigate(_ raw: String) {
    guard let url = URL(string: raw), let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
          url.user == nil, url.password == nil else {
      failure(-1000, "Only credential-free HTTP(S) addresses are allowed")
      return
    }
    webView.load(URLRequest(url: url))
  }

  func close() { webView.stopLoading(); webView.removeFromSuperview() }

  private func state(loading: Bool? = nil) {
    var event: [String: Any] = ["kind": "state", "loading": loading ?? webView.isLoading,
      "canGoBack": webView.canGoBack, "canGoForward": webView.canGoForward]
    event["url"] = webView.url?.absoluteString
    event["title"] = webView.title
    emit(id, event)
  }
  private func failure(_ code: Int, _ description: String) {
    emit(id, ["kind": "failed", "loading": false, "canGoBack": webView.canGoBack,
      "canGoForward": webView.canGoForward, "code": code, "description": description])
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) { state(loading: true) }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { state(loading: false) }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    let value = error as NSError; failure(value.code, value.localizedDescription)
  }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    let value = error as NSError; failure(value.code, value.localizedDescription)
  }
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
               decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
    guard let url = action.request.url, let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) else {
      return decisionHandler(.cancel)
    }
    decisionHandler(.allow)
  }
}

import Cocoa
import WebKit

/// A top-level WKWebView overlaid on the main Anton WebView's Sidebar viewport.
final class NativeSidebarBrowser: NSObject, WKNavigationDelegate {
  let webView: WKWebView
  private let id: String
  private weak var parent: WKWebView?
  private let emit: (String, [String: Any]) -> Void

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
    guard parent != nil,
          let x = (value["x"] as? NSNumber)?.doubleValue,
          let y = (value["y"] as? NSNumber)?.doubleValue,
          let width = (value["width"] as? NSNumber)?.doubleValue,
          let height = (value["height"] as? NSNumber)?.doubleValue else { return }
    // DOM client rectangles and WKWebView bounds use logical points, and
    // WKWebView's AppKit coordinate system is already flipped like the DOM.
    webView.frame = NSRect(x: x, y: y, width: width, height: height)
    webView.isHidden = width <= 0 || height <= 0
  }

  func hide() { webView.isHidden = true }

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

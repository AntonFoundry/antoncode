import Cocoa
import WebKit

/// Exercise the physical guest frame in a full-size AppKit window.
final class SidebarBrowserFixture: NSObject, WKNavigationDelegate {
  private let root = WKWebView()
  private let window = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 480, height: 380),
    styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false
  )
  private lazy var browser = NativeSidebarBrowser(id: "fixture", parent: root) { _, _ in }

  func start() {
    window.contentView = root
    root.navigationDelegate = self
    root.loadHTMLString("""
      <!doctype html><style>
        body { margin: 0; padding-top: 60px; }
        form { height: 38px; } #page { height: 180px; }
      </style><form><input aria-label="Address"></form><div id="page"></div>
      """, baseURL: nil)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    root.evaluateJavaScript("""
      ({ ...document.querySelector('#page').getBoundingClientRect().toJSON(),
         viewportHeight: innerHeight })
      """) { result, error in
      guard error == nil, let bounds = result as? [String: Double],
            let viewportHeight = bounds["viewportHeight"], let top = bounds["top"] else {
        fatalError("Could not measure the browser viewport: \(String(describing: error))")
      }
      let inset = self.root.bounds.height - viewportHeight
      precondition(inset > 0, "Fixture must exercise a title-bar inset")

      self.browser.place(bounds)
      let guest = self.browser.webView
      precondition(!guest.isHidden, "The guest must be visible after placement")
      precondition(abs(guest.frame.minY - top - inset) < 1,
                   "The guest must begin below the address bar, including the title-bar inset")
      precondition(guest.frame.height == bounds["height"], "Placement must retain page height")

      self.browser.close()
      print("Native sidebar guest starts below the address bar")
      exit(0)
    }
  }
}

let application = NSApplication.shared
application.setActivationPolicy(.accessory)
application.finishLaunching()
let fixture = SidebarBrowserFixture()
fixture.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 15) {
  fatalError("Timed out waiting for the native browser fixture")
}
application.run()

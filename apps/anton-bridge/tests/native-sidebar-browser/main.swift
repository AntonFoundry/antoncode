import Cocoa
import WebKit

/// Exercise the physical guest frame in a full-size AppKit window.
final class SidebarBrowserFixture: NSObject, WKNavigationDelegate {
  private let root = WKWebView()
  private let window = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 480, height: 380),
    styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false
  )
  private var activations = 0
  private var shortcuts: [String] = []
  private lazy var browser = NativeSidebarBrowser(id: "fixture", parent: root) { [weak self] _, event in
    if event["kind"] as? String == "activated" { self?.activations += 1 }
    if let command = event["command"] as? String { self?.shortcuts.append(command) }
  }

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

      let point = NSPoint(x: guest.frame.midX, y: guest.frame.midY)
      guard let hit = self.root.hitTest(self.root.convert(point, to: self.root.superview)) else {
        fatalError("The placed guest must receive pointer input")
      }
      precondition(!self.browser.activate(ifHit: self.root), "Host chrome must not activate a guest")
      precondition(self.browser.activate(ifHit: hit), "A guest click must activate the Context pane")
      func key(_ characters: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = []) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 1,
                         windowNumber: self.window.windowNumber, context: nil, characters: characters,
                         charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)!
      }
      precondition(!self.browser.handleShortcut(key("\t", 48, .control), responder: self.root))
      precondition(!self.browser.handleShortcut(key("b", 11), responder: hit))
      precondition(self.browser.handleShortcut(key("x", 7, .control), responder: hit))
      precondition(self.browser.handleShortcut(key("b", 11), responder: hit))
      precondition(self.browser.handleShortcut(key("\t", 48, [.control, .shift]), responder: hit))
      precondition(self.browser.handleShortcut(key("x", 7, .option), responder: hit))
      precondition(self.shortcuts == ["switch-buffer", "previous-tab", "m-x"])
      self.browser.setOccluded(true)
      self.browser.place(bounds)
      precondition(guest.isHidden, "A positioned guest must stay behind the notification inbox")
      self.browser.setOccluded(false)
      precondition(!guest.isHidden, "Closing the inbox should reveal the same browser view")
      self.browser.setOccluded(true)
      self.browser.hide()
      self.browser.setOccluded(false)
      precondition(!self.browser.activate(ifHit: hit), "A hidden guest cannot activate its pane")
      precondition(!self.browser.handleShortcut(key("\t", 48, .control), responder: hit))
      precondition(self.activations == 1, "Only the guest click should notify the host")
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

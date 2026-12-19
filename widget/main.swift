// The CI timeline as a desktop widget: /ci.html?widget in a borderless strip, the full height of one display, under
// every window (or above them, from the menu). Drag its inner edge to resize it. Built by scripts/widget.mjs, which
// writes the server's port and the path of the access-key file into Info.plist.
import AppKit
import ServiceManagement
import WebKit

let info = Bundle.main.infoDictionary ?? [:]
let port = info["FGPort"] as? Int ?? 4777
let tokenFile = info["FGTokenFile"] as? String ?? ""
let base = "http://127.0.0.1:\(port)"

/// What the menu sets, kept in this app's UserDefaults (so `-width 600` on the command line works too).
enum Prefs {
  static let store = UserDefaults.standard
  static var width: CGFloat {
    get { store.object(forKey: "width") == nil ? Placement.defaultWidth : CGFloat(store.double(forKey: "width")) }
    set { store.set(Double(newValue), forKey: "width") }
  }
  static var side: Side {
    get { Side(rawValue: store.string(forKey: "side") ?? "") ?? .right }
    set { store.set(newValue.rawValue, forKey: "side") }
  }
  static var onTop: Bool {
    get { store.bool(forKey: "onTop") }
    set { store.set(newValue, forKey: "onTop") }
  }
  static var display: String? {
    get { store.string(forKey: "display") }
    set { store.set(newValue, forKey: "display") }
  }
}

extension NSScreen {
  /// Stays the same across restarts and re-plugging, unlike the display number.
  var uuid: String {
    guard let n = deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID,
      let id = CGDisplayCreateUUIDFromDisplayID(n)?.takeRetainedValue()
    else { return localizedName }
    return CFUUIDCreateString(nil, id) as String
  }
}

/// Borderless windows refuse the keyboard by default; the page's buttons and dialogs need it.
final class Strip: NSPanel {
  override var canBecomeKey: Bool { true }
}

final class App: NSObject, NSApplicationDelegate, NSMenuDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  private let gripWidth: CGFloat = 8
  private let strip = Strip(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
  private let web = WKWebView(frame: .zero)
  private let grip = Grip()
  private let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
  private var retry: Timer?
  private var width = Placement.defaultWidth

  private var screen: NSScreen {
    NSScreen.screens.first { $0.uuid == Prefs.display } ?? NSScreen.screens.first ?? NSScreen.main!
  }

  func applicationDidFinishLaunching(_: Notification) {
    width = Prefs.width
    strip.hidesOnDeactivate = false
    strip.isReleasedWhenClosed = false
    strip.hasShadow = false
    strip.backgroundColor = .black
    strip.title = "FleetGalaxy CI"
    strip.contentView?.addSubview(web)
    strip.contentView?.addSubview(grip)
    web.navigationDelegate = self
    web.configuration.userContentController.add(self, name: "offline")
    web.underPageBackgroundColor = .black
    grip.onDrag = { [unowned self] x in
      width = Placement.width(draggedTo: x, side: Prefs.side, in: screen.visibleFrame)
      place()
    }
    grip.onDrop = { [unowned self] in Prefs.width = width }

    status.button?.image = NSImage(systemSymbolName: "chart.bar.xaxis", accessibilityDescription: "FleetGalaxy CI widget")
    let menu = NSMenu()
    menu.delegate = self
    status.menu = menu

    NotificationCenter.default.addObserver(
      self, selector: #selector(place), name: NSApplication.didChangeScreenParametersNotification, object: nil)
    place()
    strip.orderFrontRegardless()
    load()
  }

  @objc private func place() {
    // just above the desktop icons, or above ordinary windows; on every Space, and left alone by Mission Control
    strip.level =
      Prefs.onTop ? .floating : NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopIconWindow)) + 1)
    strip.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenNone]
    let f = Placement.frame(width: width, side: Prefs.side, in: screen.visibleFrame)
    strip.setFrame(f, display: true)
    let left = Prefs.side == .left
    grip.frame = NSRect(x: left ? f.width - gripWidth : 0, y: 0, width: gripWidth, height: f.height)
    web.frame = NSRect(x: left ? 0 : gripWidth, y: 0, width: f.width - gripWidth, height: f.height)
  }

  // MARK: the page

  /// Only once the port is known to be this user's server (see listens). Reads the key each time, so a rotated one is
  /// picked up. It travels in the fragment, which is never sent.
  @objc private func load() {
    retry?.invalidate()
    listens(on: port) { [self] mine in
      guard mine else { return offline() }
      let key = (try? String(contentsOfFile: tokenFile, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      web.load(URLRequest(url: URL(string: "\(base)/ci.html?widget=1\(key.isEmpty ? "" : "#t=\(key)")")!))
    }
  }

  private func offline() {
    web.loadHTMLString(
      """
      <body style="margin:0;display:grid;place-items:center;height:100vh;background:#04060d;color:#9fb4d6;\
      font:14px ui-monospace,Menlo,monospace;text-align:center"><p>FleetGalaxy is not running on port \(port).<br>\
      Start it with <b>npm start</b>; this fills in by itself.</p>
      """, baseURL: nil)
    retry?.invalidate()
    retry = Timer.scheduledTimer(withTimeInterval: 5, repeats: false) { [weak self] _ in self?.load() }
  }

  func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: Error) {
    let e = error as NSError
    if e.domain == NSURLErrorDomain && e.code != NSURLErrorCancelled { offline() }
  }
  /// The page lost its server (web/ci.js): off it goes, with its timers, and load() checks the port before it returns.
  func userContentController(_: WKUserContentController, didReceive _: WKScriptMessage) { offline() }
  func webViewWebContentProcessDidTerminate(_: WKWebView) { load() }

  /// Only the widget's own page loads here; every other link opens in the browser.
  func webView(
    _: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = action.request.url else { return decisionHandler(.cancel) }
    let own = url.absoluteString.hasPrefix("\(base)/ci.html?widget") || url.scheme == "about"
    if !own && ["http", "https"].contains(url.scheme) { browse(url) }
    decisionHandler(own ? .allow : .cancel)
  }

  // MARK: the menu, rebuilt each time it opens

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    let widths = NSMenu()
    for (name, w) in [("Narrow", 340), ("Medium", 480), ("Wide", 720), ("Extra wide", 1000)] {
      add(to: widths, "\(name) (\(w))", #selector(setWidth), on: Int(width) == w, value: CGFloat(w))
    }
    widths.addItem(.separator())
    add(to: widths, "Custom… (now \(Int(width)))", #selector(askWidth))
    submenu(menu, "Width", widths)

    let sides = NSMenu()
    add(to: sides, "Left", #selector(setSide), on: Prefs.side == .left, value: Side.left.rawValue)
    add(to: sides, "Right", #selector(setSide), on: Prefs.side == .right, value: Side.right.rawValue)
    submenu(menu, "Side", sides)

    if NSScreen.screens.count > 1 {
      let displays = NSMenu()
      for s in NSScreen.screens {
        add(to: displays, s.localizedName, #selector(setDisplay), on: s == screen, value: s.uuid)
      }
      submenu(menu, "Display", displays)
    }
    menu.addItem(.separator())
    add(to: menu, "Keep above windows", #selector(toggleOnTop), on: Prefs.onTop)
    add(to: menu, "Start at login", #selector(toggleLogin), on: SMAppService.mainApp.status == .enabled)
    menu.addItem(.separator())
    add(to: menu, "Reload", #selector(load))
    add(to: menu, "Open in browser", #selector(openInBrowser))
    menu.addItem(.separator())
    menu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate), keyEquivalent: "")
  }

  private func add(to menu: NSMenu, _ title: String, _ action: Selector, on: Bool = false, value: Any? = nil) {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
    item.target = self
    item.state = on ? .on : .off
    item.representedObject = value
    menu.addItem(item)
  }
  private func submenu(_ menu: NSMenu, _ title: String, _ sub: NSMenu) {
    let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    item.submenu = sub
    menu.addItem(item)
  }

  private func resize(to w: CGFloat) {
    width = Placement.clamp(w, in: screen.visibleFrame)
    Prefs.width = width
    place()
  }
  @objc private func setWidth(_ item: NSMenuItem) {
    if let w = item.representedObject as? CGFloat { resize(to: w) }
  }
  @objc private func askWidth() {
    let field = NSTextField(string: String(Int(width)))
    field.frame = NSRect(x: 0, y: 0, width: 120, height: 24)
    let ask = NSAlert()
    ask.messageText = "Widget width, in points"
    ask.informativeText = "From \(Int(Placement.minWidth)) to \(Int(screen.visibleFrame.width)) on this display."
    ask.accessoryView = field
    ask.addButton(withTitle: "Set")
    ask.addButton(withTitle: "Cancel")
    ask.window.initialFirstResponder = field
    NSApp.activate(ignoringOtherApps: true)
    if ask.runModal() == .alertFirstButtonReturn, let w = Double(field.stringValue) { resize(to: CGFloat(w)) }
  }
  @objc private func setSide(_ item: NSMenuItem) {
    Prefs.side = Side(rawValue: item.representedObject as? String ?? "") ?? .right
    place()
  }
  @objc private func setDisplay(_ item: NSMenuItem) {
    Prefs.display = item.representedObject as? String
    place()
  }
  @objc private func toggleOnTop() {
    Prefs.onTop.toggle()
    place()
  }
  @objc private func toggleLogin() {
    do {
      if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
    } catch {
      NSApp.activate(ignoringOtherApps: true)
      NSAlert(error: error).runModal()
    }
  }
  @objc private func openInBrowser() { browse(URL(string: "\(base)/ci.html")!) }

  private func browse(_ url: URL) {
    ifSafe(url, port: port, open: { NSWorkspace.shared.open(url) }, refuse: { [self] in offline() })
  }
}

let delegate = App()
NSApplication.shared.delegate = delegate
NSApplication.shared.setActivationPolicy(.accessory) // a menu-bar icon, no Dock icon
NSApplication.shared.run()

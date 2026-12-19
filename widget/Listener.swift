import Foundation

/// Whether a process of `uid` is what listens on 127.0.0.1:`port`. Asked before the page is loaded with the access key:
/// while FleetGalaxy is down another account on this Mac could take the port, and the page there would get the key.
/// Calls back on the main queue; any failure counts as no.
func listens(on port: Int, uid: uid_t = getuid(), then: @escaping (Bool) -> Void) {
  let lsof = Process()
  lsof.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
  lsof.arguments = ["-nP", "-a", "-u", String(uid), "-iTCP@127.0.0.1:\(port)", "-sTCP:LISTEN", "-t"]
  let out = Pipe()
  lsof.standardOutput = out
  lsof.standardError = FileHandle.nullDevice
  lsof.terminationHandler = { _ in
    let found = !out.fileHandleForReading.readDataToEndOfFile().isEmpty
    DispatchQueue.main.async { then(found) }
  }
  do { try lsof.run() } catch { DispatchQueue.main.async { then(false) } }
}

/// Whether a link may open in the browser. The browser keeps the key in its storage for FleetGalaxy's address, where
/// whatever holds the port could read it: that address opens only while a process of `uid` holds the port.
func ifSafe(_ url: URL, port: Int, uid: uid_t = getuid(), open: @escaping () -> Void, refuse: @escaping () -> Void) {
  guard url.port == port else { return open() }
  listens(on: port, uid: uid) { mine in mine ? open() : refuse() }
}

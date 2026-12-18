import AppKit

/// The inner edge: drag to resize. It reports the mouse's place on screen; the app turns that into a width.
final class Grip: NSView {
  var onDrag: (CGFloat) -> Void = { _ in }
  var onDrop: () -> Void = {}
  private var hot = false { didSet { needsDisplay = true } }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    trackingAreas.forEach(removeTrackingArea)
    addTrackingArea(
      NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .cursorUpdate, .activeAlways], owner: self))
  }
  override func cursorUpdate(with event: NSEvent) { NSCursor.resizeLeftRight.set() }
  override func mouseEntered(with event: NSEvent) { hot = true }
  override func mouseExited(with event: NSEvent) { hot = false }
  override func mouseDown(with event: NSEvent) { hot = true }
  override func mouseDragged(with event: NSEvent) {
    if let x = window?.convertPoint(toScreen: event.locationInWindow).x { onDrag(x) }
  }
  override func mouseUp(with event: NSEvent) {
    hot = bounds.contains(convert(event.locationInWindow, from: nil))
    onDrop()
  }
  override func draw(_ dirty: NSRect) {
    NSColor(red: 0.016, green: 0.024, blue: 0.051, alpha: 1).setFill()
    bounds.fill()
    (hot ? NSColor.systemCyan : NSColor(white: 1, alpha: 0.14)).setFill()
    NSRect(x: bounds.midX - 1, y: 0, width: 2, height: bounds.height).fill()
  }
}

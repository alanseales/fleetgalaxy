import CoreGraphics
import Foundation

/// Where the widget sits: a full-height strip on one side of a display. No AppKit, so test/widget.test.mjs can run it.
enum Side: String { case left, right }

enum Placement {
  static let minWidth: CGFloat = 280
  static let defaultWidth: CGFloat = 420

  /// A width the display can hold: never under minWidth, never wider than the display.
  static func clamp(_ width: CGFloat, in area: CGRect) -> CGFloat {
    guard width.isFinite else { return min(defaultWidth, area.width) }
    return min(max(width.rounded(), minWidth), area.width)
  }

  /// `area` is the display less the menu bar and the Dock (NSScreen.visibleFrame); the strip takes its whole height.
  static func frame(width: CGFloat, side: Side, in area: CGRect) -> CGRect {
    let w = clamp(width, in: area)
    return CGRect(x: side == .left ? area.minX : area.maxX - w, y: area.minY, width: w, height: area.height)
  }

  /// The width that puts the strip's inner edge under the mouse while it is dragged.
  static func width(draggedTo mouseX: CGFloat, side: Side, in area: CGRect) -> CGFloat {
    clamp(side == .left ? mouseX - area.minX : area.maxX - mouseX, in: area)
  }
}

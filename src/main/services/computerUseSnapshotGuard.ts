import { ComputerUseError, type Snapshot } from '@cherrystudio/computer-use'

/**
 * Largest dimension (in pixels) that can still belong to a hidden helper
 * window such as the 1x1 Explorer surface from #26501.
 */
const HIDDEN_HELPER_MAX_DIMENSION = 1

function windowTitle(snapshot: Snapshot): string {
  return snapshot.window?.title?.trim() ?? ''
}

function tinyScreenshot(snapshot: Snapshot): boolean {
  if (snapshot.screenshot?.status !== 'available') return false
  const image = snapshot.screenshot.image
  if (!image || typeof image.width !== 'number' || typeof image.height !== 'number') return false
  return image.width <= HIDDEN_HELPER_MAX_DIMENSION && image.height <= HIDDEN_HELPER_MAX_DIMENSION
}

/**
 * AX-only fallback for observations requested without a screenshot (the
 * initial `getApp()` bind uses `includeScreenshot: false`). A usable window
 * never exposes only an untitled 1x1 pane.
 */
function singleEmptyTinyPane(snapshot: Snapshot): boolean {
  if (snapshot.tree?.status !== 'available') return false
  const elements = snapshot.tree.elements
  if (!Array.isArray(elements) || elements.length !== 1) return false
  const element = elements[0]
  if (!element) return false
  const nameEmpty = (element.name ?? '').trim().length === 0
  if (!nameEmpty) return false
  const bounds = element.bounds
  const boundsTiny =
    !bounds || (bounds.width <= HIDDEN_HELPER_MAX_DIMENSION && bounds.height <= HIDDEN_HELPER_MAX_DIMENSION)
  if (!boundsTiny) return false
  // The reported Explorer helper is a Pane; any other single empty 1x1 node
  // behind an untitled window is equally non-actionable.
  return true
}

/**
 * Detects the hidden/service helper window described in #26501: untitled
 * window, single empty 1x1 pane, 1x1 screenshot. Such a surface cannot be
 * navigated and must not be handed to the model as a folder window.
 *
 * A 1x1 capture on a titled window with a rich tree is treated as a capture
 * artifact, not a helper binding, so AX actions remain available.
 *
 * Malformed snapshots (for example test doubles returning `{}`) never count
 * as helper windows; they fall through to existing handling.
 */
export function isHiddenHelperSnapshot(snapshot: Snapshot): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false
  if (!snapshot.window || !snapshot.screenshot || !snapshot.tree) return false
  const titleEmpty = windowTitle(snapshot).length === 0
  if (!titleEmpty) {
    // Titled windows are only helpers when both signals agree: tiny capture
    // and at most one tree node. Rich titled windows keep AX access even if
    // the capture came back 1x1.
    if (!tinyScreenshot(snapshot)) return false
    if (snapshot.tree.status !== 'available') return false
    const elements = snapshot.tree.elements
    if (!Array.isArray(elements)) return false
    return elements.length <= 1
  }
  if (tinyScreenshot(snapshot)) return true
  if (singleEmptyTinyPane(snapshot)) return true
  return false
}

/**
 * A 1x1 capture never yields usable coordinates, even when the AX tree is
 * rich enough to keep the observation itself.
 */
export function hasUsableScreenshot(snapshot: Snapshot): boolean {
  if (snapshot?.screenshot?.status !== 'available') return false
  return !tinyScreenshot(snapshot)
}

/**
 * Throws TARGET_UNAVAILABLE (effect none) when the snapshot is a hidden
 * helper window. Effect stays `none` because no action was attempted and
 * retrying the same binding cannot succeed.
 */
export function assertUsableSnapshot(snapshot: Snapshot): void {
  if (!isHiddenHelperSnapshot(snapshot)) return
  const appName = snapshot.app?.name?.trim() || 'application'
  throw new ComputerUseError(
    'TARGET_UNAVAILABLE',
    `Bound to a hidden helper window for "${appName}" (untitled 1x1 surface) instead of a visible window. ` +
      `Open or focus a visible ${appName} window, then observe again; when several windows exist, select the one hosting the folder view. ` +
      `Do not act on the 1x1 surface.`,
    { effect: 'none' }
  )
}

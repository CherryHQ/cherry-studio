import {
  CHAT_CENTER_FLOOR_WIDTH,
  type MainRegionSize,
  type RightPaneWidthPolicy
} from '@renderer/components/chat/shell/paneLayout'
import { resolveDockedPaneWidth } from '@renderer/components/chat/shell/paneWidthPolicy'

export type { MainRegionSize }

export const WORKBENCH_RIGHT_DEFAULT_RATIO = 0.4
export const WORKBENCH_RIGHT_MIN_WIDTH = 320
export const WORKBENCH_RIGHT_CONVERSATION_MIN_WIDTH = 420

export const WORKBENCH_BOTTOM_DEFAULT_RATIO = 0.32
export const WORKBENCH_BOTTOM_MIN_HEIGHT = 180
export const WORKBENCH_BOTTOM_CONVERSATION_MIN_HEIGHT = 280
export const WORKBENCH_BOTTOM_CLOSE_DRAG_OVERSHOOT = 80
export const WORKBENCH_COMPOSER_MIN_FALLBACK_HEIGHT = 200

const SCHEMA_DEFAULT_ARTIFACT_RIGHT_WIDTHS = new Set([280, 460])

/**
 * Treats right-pane width as customized when explicitly flagged by the user or
 * when a non-default custom width was already persisted prior to opening.
 */
export function isWorkbenchRightWidthCustomized(rightWidthCustom: boolean, storedWidth: number | null): boolean {
  if (rightWidthCustom) return true
  return (
    typeof storedWidth === 'number' &&
    Number.isFinite(storedWidth) &&
    !SCHEMA_DEFAULT_ARTIFACT_RIGHT_WIDTHS.has(storedWidth)
  )
}

export type WorkbenchDockPosition = 'right' | 'bottom'
export type WorkbenchDockInfeasibleReason = 'too_narrow' | 'too_short'
export type WorkbenchTabDropMode = 'create-group' | 'join-group'

export interface WorkbenchDockTargetFeasibility {
  feasible: boolean
  reason?: WorkbenchDockInfeasibleReason
}

export interface WorkbenchDockFeasibility {
  right: WorkbenchDockTargetFeasibility
  bottom: WorkbenchDockTargetFeasibility
}

export interface MainRegionRect extends MainRegionSize {
  left: number
  top: number
}

export interface WorkbenchPreviewBounds {
  left: number
  top: number
  width: number
  height: number
}

export interface WorkbenchTabDragLayout {
  readonly mainRect: MainRegionRect
  readonly rightPaneRect: MainRegionRect | null
  readonly bottomPaneRect: MainRegionRect | null
  readonly sourceGroup: WorkbenchDockPosition
}

export interface WorkbenchTabDropTarget {
  readonly target: WorkbenchDockPosition
  readonly mode: WorkbenchTabDropMode
}

/**
 * Checks whether right and bottom docking can both satisfy their panel and
 * conversation minimum targets within the available main region.
 */
export function evaluateWorkbenchDockFeasibility(
  mainRegion: MainRegionSize | null,
  rightMinWidth = WORKBENCH_RIGHT_MIN_WIDTH
): WorkbenchDockFeasibility {
  if (!mainRegion || mainRegion.width <= 0 || mainRegion.height <= 0) {
    return {
      right: { feasible: true },
      bottom: { feasible: true }
    }
  }

  const requiredRightWidth = Math.max(rightMinWidth, WORKBENCH_RIGHT_MIN_WIDTH) + WORKBENCH_RIGHT_CONVERSATION_MIN_WIDTH
  const requiredBottomHeight = WORKBENCH_BOTTOM_MIN_HEIGHT + WORKBENCH_BOTTOM_CONVERSATION_MIN_HEIGHT

  return {
    right: mainRegion.width >= requiredRightWidth ? { feasible: true } : { feasible: false, reason: 'too_narrow' },
    bottom: mainRegion.height >= requiredBottomHeight ? { feasible: true } : { feasible: false, reason: 'too_short' }
  }
}

/**
 * Resolves the docked right-pane width. Uses the workbench 40% target (min 320px
 * when feasible) until the user customizes width, while keeping the shell width
 * policy and panel presets authoritative.
 */
export function resolveWorkbenchRightWidth(
  availableWidth: number,
  storedWidth: number | null,
  policy: RightPaneWidthPolicy,
  useWorkbenchDefault: boolean
): number {
  const clampedStored =
    storedWidth !== null
      ? Math.min(policy.maxWidth ?? Number.POSITIVE_INFINITY, Math.max(policy.minWidth, Math.round(storedWidth)))
      : null

  if (!useWorkbenchDefault || clampedStored !== null) {
    const target = clampedStored ?? Math.max(policy.minWidth, WORKBENCH_RIGHT_MIN_WIDTH)
    return availableWidth <= 0 ? target : Math.round(resolveDockedPaneWidth(availableWidth, target, policy.minWidth))
  }

  const minTarget =
    availableWidth <= 0 || availableWidth >= WORKBENCH_RIGHT_MIN_WIDTH + WORKBENCH_RIGHT_CONVERSATION_MIN_WIDTH
      ? Math.max(policy.minWidth, WORKBENCH_RIGHT_MIN_WIDTH)
      : policy.minWidth

  if (availableWidth <= 0) {
    return Math.min(policy.maxWidth ?? Number.POSITIVE_INFINITY, minTarget)
  }

  const ratioWidth = Math.round(availableWidth * WORKBENCH_RIGHT_DEFAULT_RATIO)
  const maxForConversation = Math.max(minTarget, availableWidth - WORKBENCH_RIGHT_CONVERSATION_MIN_WIDTH)
  const target = Math.min(
    policy.maxWidth ?? Number.POSITIVE_INFINITY,
    Math.max(minTarget, Math.min(ratioWidth, maxForConversation))
  )

  return Math.round(resolveDockedPaneWidth(availableWidth, target, policy.minWidth))
}

export function getBottomPaneSpaceCap(availableHeight: number): number {
  if (availableHeight <= 0) return WORKBENCH_BOTTOM_MIN_HEIGHT
  return Math.max(WORKBENCH_BOTTOM_MIN_HEIGHT, Math.floor(availableHeight - WORKBENCH_BOTTOM_CONVERSATION_MIN_HEIGHT))
}

/**
 * Resolves the docked bottom-pane height from the saved custom height or 32%
 * initial ratio, temporarily clamping to available height without overwriting the saved value.
 */
export function resolveDockedBottomHeight(availableHeight: number, savedHeight: number | null): number {
  if (availableHeight <= 0) return 0
  const target =
    savedHeight === null ? Math.round(availableHeight * WORKBENCH_BOTTOM_DEFAULT_RATIO) : Math.round(savedHeight)
  const cap = getBottomPaneSpaceCap(availableHeight)

  if (availableHeight < WORKBENCH_BOTTOM_MIN_HEIGHT + WORKBENCH_BOTTOM_CONVERSATION_MIN_HEIGHT) {
    const fallbackCap = Math.max(0, Math.floor(availableHeight - WORKBENCH_COMPOSER_MIN_FALLBACK_HEIGHT))
    return Math.max(0, Math.min(target, Math.min(WORKBENCH_BOTTOM_MIN_HEIGHT, fallbackCap)))
  }

  return Math.min(cap, Math.max(WORKBENCH_BOTTOM_MIN_HEIGHT, target))
}

/**
 * Auto-collapses a docked workbench group when shrinking the viewport leaves no
 * usable space along that pane's axis.
 */
export function shouldAutoCollapseDockedWorkbench({
  dockPosition,
  mainRegion,
  rightMinWidth,
  composerReservedHeight = WORKBENCH_COMPOSER_MIN_FALLBACK_HEIGHT
}: {
  dockPosition: WorkbenchDockPosition
  mainRegion: MainRegionSize | null
  rightMinWidth: number
  composerReservedHeight?: number
}): boolean {
  if (!mainRegion || mainRegion.width <= 0 || mainRegion.height <= 0) return false

  if (dockPosition === 'bottom') {
    const requiredHeight = Math.max(WORKBENCH_COMPOSER_MIN_FALLBACK_HEIGHT, composerReservedHeight) + 96
    return mainRegion.height < requiredHeight
  }

  return mainRegion.width < Math.min(rightMinWidth, CHAT_CENTER_FLOOR_WIDTH) + CHAT_CENTER_FLOOR_WIDTH
}

const EDGE_DROP_ZONE_RATIO = 0.34
const EDGE_OUTER_SLOP_PX = 8

function pointInRect(point: { x: number; y: number }, rect: MainRegionRect | null, slop = EDGE_OUTER_SLOP_PX): boolean {
  if (!rect || rect.width <= 0 || rect.height <= 0) return false
  return (
    point.x >= rect.left - slop &&
    point.x <= rect.left + rect.width + slop &&
    point.y >= rect.top - slop &&
    point.y <= rect.top + rect.height + slop
  )
}

/**
 * Determines whether dragging an individual tab targets the opposite edge (creating
 * or reopening that group) or an already-open opposite tab group. Releasing outside
 * candidate destinations (e.g., center conversation) returns null to cancel.
 */
export function resolveTabDockDragTarget(
  point: { x: number; y: number },
  layout: WorkbenchTabDragLayout,
  feasibility: WorkbenchDockFeasibility
): WorkbenchTabDropTarget | null {
  const { mainRect, rightPaneRect, bottomPaneRect, sourceGroup } = layout
  if (mainRect.width <= 0 || mainRect.height <= 0) return null

  if (!pointInRect(point, mainRect)) return null

  const targetGroup: WorkbenchDockPosition = sourceGroup === 'right' ? 'bottom' : 'right'
  if (!feasibility[targetGroup].feasible) return null

  if (targetGroup === 'bottom') {
    if (bottomPaneRect && pointInRect(point, bottomPaneRect, EDGE_OUTER_SLOP_PX)) {
      return { target: 'bottom', mode: 'join-group' }
    }
    const relX = point.x - mainRect.left
    const relY = point.y - mainRect.top
    const conversationWidth = rightPaneRect ? Math.max(0, mainRect.width - rightPaneRect.width) : mainRect.width
    const inBottomEdge =
      relY >= mainRect.height * (1 - EDGE_DROP_ZONE_RATIO) && relX <= Math.max(conversationWidth, mainRect.width * 0.85)
    return inBottomEdge ? { target: 'bottom', mode: 'create-group' } : null
  }

  if (rightPaneRect && pointInRect(point, rightPaneRect, EDGE_OUTER_SLOP_PX)) {
    return { target: 'right', mode: 'join-group' }
  }
  const relX = point.x - mainRect.left
  const inRightEdge = relX >= mainRect.width * (1 - EDGE_DROP_ZONE_RATIO)
  return inRightEdge ? { target: 'right', mode: 'create-group' } : null
}

/**
 * Computes the exact preview rectangle (in main-region coordinates) matching the
 * committed destination group bounds upon drop.
 */
export function computeTabDockPreviewBounds(
  dropTarget: WorkbenchTabDropTarget,
  layout: WorkbenchTabDragLayout,
  resolvedRightWidth: number,
  resolvedBottomHeight: number,
  sourceWillCollapse: boolean
): WorkbenchPreviewBounds {
  const { mainRect, rightPaneRect, bottomPaneRect } = layout

  if (dropTarget.target === 'bottom') {
    if (dropTarget.mode === 'join-group' && bottomPaneRect) {
      return {
        left: Math.round(bottomPaneRect.left - mainRect.left),
        top: Math.round(bottomPaneRect.top - mainRect.top),
        width: Math.round(bottomPaneRect.width),
        height: Math.round(bottomPaneRect.height)
      }
    }
    const height = Math.min(mainRect.height, Math.max(0, Math.round(resolvedBottomHeight)))
    const rightOccupied = !sourceWillCollapse && rightPaneRect ? Math.round(rightPaneRect.width) : 0
    return {
      left: 0,
      top: Math.max(0, Math.round(mainRect.height - height)),
      width: Math.max(0, Math.round(mainRect.width - rightOccupied)),
      height
    }
  }

  if (dropTarget.mode === 'join-group' && rightPaneRect) {
    return {
      left: Math.round(rightPaneRect.left - mainRect.left),
      top: Math.round(rightPaneRect.top - mainRect.top),
      width: Math.round(rightPaneRect.width),
      height: Math.round(rightPaneRect.height)
    }
  }

  const width = Math.min(mainRect.width, Math.max(0, Math.round(resolvedRightWidth)))
  return {
    left: Math.max(0, Math.round(mainRect.width - width)),
    top: 0,
    width,
    height: Math.round(mainRect.height)
  }
}

/** Backwards-compatible helper retained for unit tests checking simple edge hits. */
export function resolveDockDragTarget(
  point: { x: number; y: number },
  mainRegionRect: MainRegionRect,
  feasibility: WorkbenchDockFeasibility
): WorkbenchDockPosition | null {
  if (!pointInRect(point, mainRegionRect)) return null
  const relX = point.x - mainRegionRect.left
  const relY = point.y - mainRegionRect.top
  const inRight = feasibility.right.feasible && relX >= mainRegionRect.width * 0.52
  const inBottom = feasibility.bottom.feasible && relY >= mainRegionRect.height * 0.52
  if (!inRight && !inBottom) return null
  if (inRight && !inBottom) return 'right'
  if (inBottom && !inRight) return 'bottom'
  return (mainRegionRect.height - relY) / mainRegionRect.height <= (mainRegionRect.width - relX) / mainRegionRect.width
    ? 'bottom'
    : 'right'
}

export function computeDockPreviewBounds(
  target: WorkbenchDockPosition,
  mainRegion: MainRegionSize,
  resolvedRightWidth: number,
  resolvedBottomHeight: number
): WorkbenchPreviewBounds {
  return computeTabDockPreviewBounds(
    { target, mode: 'create-group' },
    {
      mainRect: { left: 0, top: 0, width: mainRegion.width, height: mainRegion.height },
      rightPaneRect: null,
      bottomPaneRect: null,
      sourceGroup: target === 'bottom' ? 'right' : 'bottom'
    },
    resolvedRightWidth,
    resolvedBottomHeight,
    true
  )
}

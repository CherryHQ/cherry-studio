import { describe, expect, it } from 'vitest'

import { getRightPaneWidthPolicy } from '@renderer/components/chat/shell/paneLayout'

import {
  computeDockPreviewBounds,
  computeTabDockPreviewBounds,
  evaluateWorkbenchDockFeasibility,
  getBottomPaneSpaceCap,
  isWorkbenchRightWidthCustomized,
  resolveDockDragTarget,
  resolveDockedBottomHeight,
  resolveTabDockDragTarget,
  resolveWorkbenchRightWidth,
  shouldAutoCollapseDockedWorkbench,
  WORKBENCH_BOTTOM_DEFAULT_RATIO,
  WORKBENCH_BOTTOM_MIN_HEIGHT,
  WORKBENCH_RIGHT_DEFAULT_RATIO,
  WORKBENCH_RIGHT_MIN_WIDTH
} from '../workbenchDockLayout'

describe('workbenchDockLayout', () => {
  it('evaluates right and bottom feasibility against minimum panel + conversation targets', () => {
    expect(evaluateWorkbenchDockFeasibility({ width: 900, height: 600 })).toEqual({
      right: { feasible: true },
      bottom: { feasible: true }
    })

    expect(evaluateWorkbenchDockFeasibility({ width: 700, height: 600 })).toEqual({
      right: { feasible: false, reason: 'too_narrow' },
      bottom: { feasible: true }
    })

    expect(evaluateWorkbenchDockFeasibility({ width: 900, height: 420 })).toEqual({
      right: { feasible: true },
      bottom: { feasible: false, reason: 'too_short' }
    })
  })

  it('uses ~40% width with 320px floor by default while honoring custom right width', () => {
    const policy = getRightPaneWidthPolicy()

    expect(resolveWorkbenchRightWidth(1000, null, policy, true)).toBe(Math.round(1000 * WORKBENCH_RIGHT_DEFAULT_RATIO))
    expect(resolveWorkbenchRightWidth(760, null, policy, true)).toBe(WORKBENCH_RIGHT_MIN_WIDTH)
    expect(resolveWorkbenchRightWidth(1000, 520, policy, false)).toBe(520)

    expect(isWorkbenchRightWidthCustomized(false, 280)).toBe(false)
    expect(isWorkbenchRightWidthCustomized(false, 460)).toBe(false)
    expect(isWorkbenchRightWidthCustomized(false, 520)).toBe(true)
    expect(isWorkbenchRightWidthCustomized(true, 280)).toBe(true)
  })

  it('resolves bottom height from 32% initial ratio or saved custom height and clamps to available space', () => {
    expect(resolveDockedBottomHeight(800, null)).toBe(Math.round(800 * WORKBENCH_BOTTOM_DEFAULT_RATIO))
    expect(resolveDockedBottomHeight(800, 120)).toBe(WORKBENCH_BOTTOM_MIN_HEIGHT)
    expect(resolveDockedBottomHeight(800, 700)).toBe(getBottomPaneSpaceCap(800))
    expect(resolveDockedBottomHeight(600, 340)).toBe(320)
  })

  it('auto-collapses when viewport leaves no usable conversation or composer space', () => {
    expect(
      shouldAutoCollapseDockedWorkbench({
        dockPosition: 'bottom',
        mainRegion: { width: 900, height: 260 },
        rightMinWidth: 255
      })
    ).toBe(true)

    expect(
      shouldAutoCollapseDockedWorkbench({
        dockPosition: 'bottom',
        mainRegion: { width: 900, height: 500 },
        rightMinWidth: 255
      })
    ).toBe(false)

    expect(
      shouldAutoCollapseDockedWorkbench({
        dockPosition: 'right',
        mainRegion: { width: 390, height: 600 },
        rightMinWidth: 255
      })
    ).toBe(true)
  })

  it('resolves drag dock targets and computes exact preview bounds matching committed dimensions', () => {
    const region = { left: 100, top: 50, width: 1000, height: 700 }
    const feasibility = evaluateWorkbenchDockFeasibility(region)

    expect(resolveDockDragTarget({ x: 250, y: 200 }, region, feasibility)).toBeNull()
    expect(resolveDockDragTarget({ x: 1060, y: 200 }, region, feasibility)).toBe('right')
    expect(resolveDockDragTarget({ x: 400, y: 710 }, region, feasibility)).toBe('bottom')

    expect(
      resolveDockDragTarget({ x: 400, y: 710 }, region, evaluateWorkbenchDockFeasibility({ width: 1000, height: 420 }))
    ).toBeNull()

    expect(computeDockPreviewBounds('right', { width: 1000, height: 700 }, 400, 240)).toEqual({
      left: 600,
      top: 0,
      width: 400,
      height: 700
    })

    expect(computeDockPreviewBounds('bottom', { width: 1000, height: 700 }, 400, 240)).toEqual({
      left: 0,
      top: 460,
      width: 1000,
      height: 240
    })

    // Per-tab drag resolves edge-creation and existing-group drops with matching preview bounds.
    const createBottomLayout = {
      mainRect: { left: 0, top: 0, width: 1000, height: 700 },
      rightPaneRect: { left: 600, top: 0, width: 400, height: 700 },
      bottomPaneRect: null,
      sourceGroup: 'right' as const
    }
    const edgeTarget = resolveTabDockDragTarget({ x: 300, y: 650 }, createBottomLayout, feasibility)
    expect(edgeTarget).toEqual({ target: 'bottom', mode: 'create-group' })
    expect(computeTabDockPreviewBounds(edgeTarget!, createBottomLayout, 400, 240, false)).toEqual({
      left: 0,
      top: 460,
      width: 600,
      height: 240
    })

    const joinBottomLayout = {
      mainRect: { left: 0, top: 0, width: 1000, height: 700 },
      rightPaneRect: { left: 600, top: 0, width: 400, height: 700 },
      bottomPaneRect: { left: 0, top: 460, width: 600, height: 240 },
      sourceGroup: 'right' as const
    }
    const joinTarget = resolveTabDockDragTarget({ x: 250, y: 500 }, joinBottomLayout, feasibility)
    expect(joinTarget).toEqual({ target: 'bottom', mode: 'join-group' })
    expect(computeTabDockPreviewBounds(joinTarget!, joinBottomLayout, 400, 240, false)).toEqual({
      left: 0,
      top: 460,
      width: 600,
      height: 240
    })
  })
})

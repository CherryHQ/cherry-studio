import { describe, expect, it } from 'vitest'

import {
  computeToolbarPinOverflow,
  DEFAULT_AGENT_WORKBENCH_CONFIG,
  detectNewlyInstalledToolIds,
  movePinnedToolByDelta,
  moveToolByDelta,
  reconcileWorkbenchTools,
  reorderPinnedTools,
  reorderWorkbenchOrder,
  setDockPositionConfig,
  setToolHidden,
  togglePinTool,
  type WorkbenchToolDescriptor
} from '../agentWorkbenchModel'

const DESCRIPTORS: readonly WorkbenchToolDescriptor[] = [
  { id: 'files', kind: 'builtin', defaultOrder: 10, canMaximize: true },
  { id: 'browser', kind: 'builtin', defaultOrder: 20, canMaximize: true },
  { id: 'terminal', kind: 'builtin', defaultOrder: 30, canMaximize: true },
  { id: 'trace', kind: 'builtin', defaultOrder: 40, canMaximize: false },
  { id: 'plugin-a', kind: 'plugin', pluginId: 'acme.plugin', defaultOrder: 25, canMaximize: true }
]

describe('agentWorkbenchModel', () => {
  it('reconciles tools by saved order, fallback order, and id while preserving disabled preferences', () => {
    const config = {
      order: ['terminal', 'browser', 'files', 'trace'],
      pinnedIds: ['plugin-a', 'files'],
      hiddenIds: ['trace'],
      dockPosition: 'bottom' as const
    }

    const withoutBrowser = reconcileWorkbenchTools(
      config,
      DESCRIPTORS.filter((item) => item.id !== 'browser')
    )
    expect(withoutBrowser.orderedTools.map((t) => t.id)).toEqual(['terminal', 'files', 'trace', 'plugin-a'])
    expect(withoutBrowser.gridTools.map((t) => t.id)).toEqual(['terminal', 'files', 'plugin-a'])
    expect(withoutBrowser.pinnedTools.map((t) => t.id)).toEqual(['plugin-a', 'files'])

    const reorderedWhileBrowserDisabled = reorderWorkbenchOrder(config, ['files', 'terminal', 'plugin-a'])
    expect(reorderedWhileBrowserDisabled.order).toEqual(['files', 'browser', 'terminal', 'trace', 'plugin-a'])
  })

  it('auto-unpins when hiding a tool and keeps pin order independent from grid order', () => {
    let config = togglePinTool(DEFAULT_AGENT_WORKBENCH_CONFIG, 'terminal')
    config = togglePinTool(config, 'files')
    expect(config.pinnedIds).toEqual(['terminal', 'files'])

    config = moveToolByDelta(config, 'terminal', -1, ['files', 'changes', 'browser', 'terminal', 'trace'])
    expect(config.order).toEqual(['files', 'changes', 'terminal', 'browser', 'trace'])
    expect(config.pinnedIds).toEqual(['terminal', 'files'])

    config = movePinnedToolByDelta(config, 'files', -1, config.pinnedIds)
    expect(config.pinnedIds).toEqual(['files', 'terminal'])

    config = reorderPinnedTools(config, ['terminal', 'files'])
    expect(config.pinnedIds).toEqual(['terminal', 'files'])

    config = setToolHidden(config, 'terminal', true)
    expect(config.hiddenIds).toEqual(['terminal'])
    expect(config.pinnedIds).toEqual(['files'])

    config = setToolHidden(config, 'terminal', false)
    config = setDockPositionConfig(config, 'bottom')
    expect(config.hiddenIds).toEqual([])
    expect(config.dockPosition).toBe('bottom')
  })

  it('detects only newly added plugin tools after initial baseline inventory is recorded', () => {
    const initial = detectNewlyInstalledToolIds(null, ['files', 'changes', 'browser', 'terminal'], ['plugin-initial'])
    expect(initial.newlyInstalledIds).toEqual([])
    expect(initial.nextSeenToolIds).toEqual(['files', 'changes', 'browser', 'terminal', 'trace', 'plugin-initial'])

    const dynamicInstall = detectNewlyInstalledToolIds(
      initial.nextSeenToolIds,
      ['files', 'browser', 'terminal', 'plugin-initial', 'plugin-new'],
      ['plugin-initial', 'plugin-new']
    )
    expect(dynamicInstall.newlyInstalledIds).toEqual(['plugin-new'])
    expect(dynamicInstall.nextSeenToolIds).toContain('plugin-new')

    const afterRestart = detectNewlyInstalledToolIds(
      dynamicInstall.nextSeenToolIds,
      ['files', 'browser', 'terminal', 'plugin-initial', 'plugin-new'],
      ['plugin-initial', 'plugin-new']
    )
    expect(afterRestart.newlyInstalledIds).toEqual([])
  })

  it('overflows leftmost pins into menu while preserving saved pin order in both lists', () => {
    const pins = ['a', 'b', 'c', 'd']
    expect(computeToolbarPinOverflow(pins, null)).toEqual({
      visiblePins: ['a', 'b', 'c', 'd'],
      overflowPins: []
    })

    expect(computeToolbarPinOverflow(pins, 140)).toEqual({
      visiblePins: ['a', 'b', 'c', 'd'],
      overflowPins: []
    })

    expect(computeToolbarPinOverflow(pins, 90)).toEqual({
      overflowPins: ['a', 'b'],
      visiblePins: ['c', 'd']
    })

    expect(computeToolbarPinOverflow(pins, 30)).toEqual({
      overflowPins: ['a', 'b', 'c', 'd'],
      visiblePins: []
    })
  })
})

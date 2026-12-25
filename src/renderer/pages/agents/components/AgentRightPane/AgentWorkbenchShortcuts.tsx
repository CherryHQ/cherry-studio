import { useCallback, useRef } from 'react'

import { useOptionalTerminalResources } from '@renderer/components/terminal/TerminalResourcesProvider'
import {
  useCommandContextKey,
  useCommandContextReader,
  useCommandHandler,
  useCommandShortcutPreferences
} from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { getCommandShortcutLabel } from '@renderer/utils/command'
import { isMac, platform } from '@renderer/utils/platform'
import type { SupportedPlatform } from '@shared/types/command'
import type { CommandId } from '@shared/utils/command'

import { useAgentWorkbench } from './AgentWorkbenchContext'
import { type WorkbenchBuiltinToolId, WORKBENCH_TOOL_COMMAND_IDS } from './agentWorkbenchModel'
import { isGroupShowingLauncher, isNewTabKey, type WorkbenchDockGroup } from './agentWorkbenchTabLayout'

const currentPlatform = platform as SupportedPlatform | undefined

function isNodeBlockedTarget(node: unknown): boolean {
  if (!(node instanceof Element)) return false
  if (node.tagName === 'WEBVIEW') return true
  if (node.getAttribute('data-terminal-surface') === 'true') return true
  return node.getAttribute('role') === 'textbox'
}

export function isBlockedKeyboardTarget(event?: KeyboardEvent): boolean {
  if (event) {
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process' || event.key === 'Dead') {
      return true
    }
    for (const node of event.composedPath()) {
      if (isNodeBlockedTarget(node)) return true
      if (node instanceof Element && node.closest('[data-terminal-surface="true"]')) return true
    }
  }
  const activeElement = typeof document !== 'undefined' ? document.activeElement : null
  if (activeElement) {
    if (isNodeBlockedTarget(activeElement) || activeElement.closest('[data-terminal-surface="true"]')) {
      return true
    }
  }
  return false
}

export function useWorkbenchShortcutLabel(command: CommandId | undefined): string {
  const preferences = useCommandShortcutPreferences()
  const context = useCommandContextReader()
  if (!command) return ''
  return getCommandShortcutLabel(command, preferences[command], {
    context,
    isMac,
    platform: currentPlatform
  })
}

export function AgentWorkbenchShortcuts({ active }: { active: boolean }) {
  const isActiveTab = useIsActiveTab()
  const workbench = useAgentWorkbench()
  const terminal = useOptionalTerminalResources()
  const lastKeyEventRef = useRef<KeyboardEvent | undefined>(undefined)

  const workbenchActive = active && isActiveTab && Boolean(workbench.sessionId)
  useCommandContextKey('agent.workbench.active', workbenchActive)

  const shouldHandleKeyEvent = useCallback((event: KeyboardEvent) => {
    if (isBlockedKeyboardTarget(event)) return false
    lastKeyEventRef.current = event
    return true
  }, [])

  const resolveTargetGroup = useCallback((): WorkbenchDockGroup => {
    const event = lastKeyEventRef.current
    if (event) {
      for (const node of event.composedPath()) {
        if (node instanceof Element) {
          const group = node.getAttribute('data-workbench-group')
          if (group === 'right' || group === 'bottom') return group
        }
      }
    }
    const activeGroup =
      typeof document !== 'undefined'
        ? document.activeElement?.closest('[data-workbench-group]')?.getAttribute('data-workbench-group')
        : null
    if (activeGroup === 'right' || activeGroup === 'bottom') return activeGroup

    const { lastFocusedGroup, openByGroup } = workbench.dockStateRef.current
    if (openByGroup[lastFocusedGroup]) return lastFocusedGroup
    if (openByGroup.bottom && !openByGroup.right) return 'bottom'
    return 'right'
  }, [workbench.dockStateRef])

  const isBuiltinToolEnabled = useCallback(
    (toolId: WorkbenchBuiltinToolId) => {
      const tool = workbench.orderedTools.find((entry) => entry.id === toolId)
      return Boolean(tool && !tool.hidden)
    },
    [workbench.orderedTools]
  )

  const canRunTool = useCallback(
    (toolId: WorkbenchBuiltinToolId, extraEnabled = true) =>
      workbenchActive && isBuiltinToolEnabled(toolId) && extraEnabled,
    [isBuiltinToolEnabled, workbenchActive]
  )

  const openBuiltinTool = useCallback(
    (toolId: WorkbenchBuiltinToolId, forceCreateNew = false) => {
      if (!isBuiltinToolEnabled(toolId)) return
      const targetGroup = resolveTargetGroup()
      const currentDock = workbench.dockStateRef.current
      const activeKey = currentDock.activeKeyByGroup[targetGroup]
      const showingLauncher = isGroupShowingLauncher(currentDock, targetGroup)
      const replaceTabKey = isNewTabKey(activeKey) ? activeKey : null
      workbench.openTool(toolId, {
        manual: true,
        group: targetGroup,
        createNew: forceCreateNew || showingLauncher,
        replaceTabKey
      })
    },
    [isBuiltinToolEnabled, resolveTargetGroup, workbench]
  )

  useCommandHandler('agent.workbench.toggle_bottom', () => workbench.toggleWorkbench('bottom'), {
    enabled: workbenchActive && (workbench.dockState.openByGroup.bottom || workbench.feasibility.bottom.feasible),
    shouldHandleKeyEvent
  })

  useCommandHandler(
    'agent.workbench.new_tab',
    () => {
      workbench.openNewTab(resolveTargetGroup())
    },
    {
      enabled: workbenchActive,
      shouldHandleKeyEvent
    }
  )

  useCommandHandler('agent.workbench.open_terminal', () => openBuiltinTool('terminal', true), {
    enabled: canRunTool('terminal', !terminal?.creating),
    shouldHandleKeyEvent
  })

  useCommandHandler(WORKBENCH_TOOL_COMMAND_IDS.files, () => openBuiltinTool('files'), {
    enabled: canRunTool('files'),
    shouldHandleKeyEvent
  })

  useCommandHandler(WORKBENCH_TOOL_COMMAND_IDS.changes, () => openBuiltinTool('changes'), {
    enabled: canRunTool('changes'),
    shouldHandleKeyEvent
  })

  useCommandHandler(WORKBENCH_TOOL_COMMAND_IDS.browser, () => openBuiltinTool('browser'), {
    enabled: canRunTool('browser'),
    shouldHandleKeyEvent
  })

  useCommandHandler(WORKBENCH_TOOL_COMMAND_IDS.trace, () => openBuiltinTool('trace'), {
    enabled: canRunTool('trace'),
    shouldHandleKeyEvent
  })

  return null
}

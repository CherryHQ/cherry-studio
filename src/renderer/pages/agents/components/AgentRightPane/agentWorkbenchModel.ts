import type { AgentWorkbenchConfig, AgentWorkbenchDockPosition } from '@shared/data/preference/preferenceTypes'
import type { CommandId } from '@shared/utils/command'

export const WORKBENCH_LAUNCHER_PANE_ID = 'workbench-launcher'

export const WORKBENCH_BUILTIN_TOOL_IDS = ['files', 'changes', 'browser', 'terminal', 'trace'] as const
export type WorkbenchBuiltinToolId = (typeof WORKBENCH_BUILTIN_TOOL_IDS)[number]

/** Stable command bindings keyed by built-in tool ID (never by grid order; plugins excluded). */
export const WORKBENCH_TOOL_COMMAND_IDS = {
  files: 'agent.workbench.open_files',
  changes: 'agent.workbench.open_changes',
  browser: 'agent.workbench.open_browser',
  terminal: 'agent.workbench.open_terminal',
  trace: 'agent.workbench.open_trace'
} as const satisfies Readonly<Record<WorkbenchBuiltinToolId, CommandId>>

/** Local single-key shortcuts active when the launcher surface has focus. */
export const WORKBENCH_LAUNCHER_QUICK_KEYS = {
  files: 'F',
  changes: 'C',
  browser: 'B',
  terminal: 'T',
  trace: 'R'
} as const satisfies Readonly<Record<WorkbenchBuiltinToolId, string>>

export function getWorkbenchToolCommandId(toolId: string): CommandId | undefined {
  return Object.hasOwn(WORKBENCH_TOOL_COMMAND_IDS, toolId)
    ? WORKBENCH_TOOL_COMMAND_IDS[toolId as WorkbenchBuiltinToolId]
    : undefined
}

export function getWorkbenchLauncherQuickKey(toolId: string): string | undefined {
  return Object.hasOwn(WORKBENCH_LAUNCHER_QUICK_KEYS, toolId)
    ? WORKBENCH_LAUNCHER_QUICK_KEYS[toolId as WorkbenchBuiltinToolId]
    : undefined
}

const WORKBENCH_BUILTIN_TOOL_SET = new Set<string>([...WORKBENCH_BUILTIN_TOOL_IDS, 'subagent-graph'])

export const DEFAULT_AGENT_WORKBENCH_CONFIG: AgentWorkbenchConfig = {
  order: [...WORKBENCH_BUILTIN_TOOL_IDS],
  pinnedIds: [],
  hiddenIds: [],
  dockPosition: 'right'
}

export interface WorkbenchToolDescriptor {
  readonly id: string
  readonly kind: 'builtin' | 'plugin'
  readonly pluginId?: string
  readonly defaultOrder: number
  readonly canMaximize: boolean
}

export interface ResolvedWorkbenchTool<TDescriptor extends WorkbenchToolDescriptor = WorkbenchToolDescriptor> {
  readonly id: string
  readonly descriptor: TDescriptor
  readonly pinned: boolean
  readonly hidden: boolean
}

function dedupeStrings(values: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of values) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  return result
}

export function normalizeWorkbenchConfig(config: AgentWorkbenchConfig | null | undefined): AgentWorkbenchConfig {
  const hiddenIds = dedupeStrings(config?.hiddenIds)
  const hiddenSet = new Set(hiddenIds)
  return {
    order: dedupeStrings(config?.order),
    pinnedIds: dedupeStrings(config?.pinnedIds).filter((id) => !hiddenSet.has(id)),
    hiddenIds,
    dockPosition: config?.dockPosition === 'bottom' ? 'bottom' : 'right'
  }
}

/**
 * Reconciles saved user customization against the currently eligible built-in and
 * plugin tools without erasing preferences for temporarily unavailable tools.
 */
export function reconcileWorkbenchTools<TDescriptor extends WorkbenchToolDescriptor>(
  rawConfig: AgentWorkbenchConfig | null | undefined,
  eligibleTools: readonly TDescriptor[]
): {
  config: AgentWorkbenchConfig
  orderedTools: ResolvedWorkbenchTool<TDescriptor>[]
  gridTools: ResolvedWorkbenchTool<TDescriptor>[]
  pinnedTools: ResolvedWorkbenchTool<TDescriptor>[]
} {
  const config = normalizeWorkbenchConfig(rawConfig)
  const orderIndex = new Map<string, number>()
  config.order.forEach((id, idx) => orderIndex.set(id, idx))

  const dedupedEligible: TDescriptor[] = []
  const seenIds = new Set<string>()
  for (const tool of eligibleTools) {
    if (seenIds.has(tool.id)) continue
    seenIds.add(tool.id)
    dedupedEligible.push(tool)
  }

  dedupedEligible.sort((a, b) => {
    const aIdx = orderIndex.get(a.id) ?? Number.POSITIVE_INFINITY
    const bIdx = orderIndex.get(b.id) ?? Number.POSITIVE_INFINITY
    if (aIdx !== bIdx) return aIdx - bIdx
    if (a.defaultOrder !== b.defaultOrder) return a.defaultOrder - b.defaultOrder
    return a.id.localeCompare(b.id)
  })

  const hiddenSet = new Set(config.hiddenIds)
  const pinnedSet = new Set(config.pinnedIds)
  const resolvedById = new Map<string, ResolvedWorkbenchTool<TDescriptor>>()

  const orderedTools = dedupedEligible.map((descriptor) => {
    const hidden = hiddenSet.has(descriptor.id)
    const entry: ResolvedWorkbenchTool<TDescriptor> = {
      id: descriptor.id,
      descriptor,
      hidden,
      pinned: !hidden && pinnedSet.has(descriptor.id)
    }
    resolvedById.set(descriptor.id, entry)
    return entry
  })

  const gridTools = orderedTools.filter((tool) => !tool.hidden)
  const pinnedTools: ResolvedWorkbenchTool<TDescriptor>[] = []
  for (const id of config.pinnedIds) {
    const entry = resolvedById.get(id)
    if (entry && entry.pinned) {
      pinnedTools.push(entry)
    }
  }

  return {
    config,
    orderedTools,
    gridTools,
    pinnedTools
  }
}

/**
 * Replaces the relative order of `reorderedSubsetIds` inside `existingOrder` while
 * preserving positions of tools that are currently hidden or unavailable.
 */
export function reorderSubsetIds(existingOrder: readonly string[], reorderedSubsetIds: readonly string[]): string[] {
  const nextSubset = dedupeStrings(reorderedSubsetIds)
  const subsetSet = new Set(nextSubset)
  const result = [...dedupeStrings(existingOrder)]
  let cursor = 0

  for (let i = 0; i < result.length; i += 1) {
    if (subsetSet.has(result[i])) {
      result[i] = nextSubset[cursor]
      cursor += 1
    }
  }

  while (cursor < nextSubset.length) {
    result.push(nextSubset[cursor])
    cursor += 1
  }

  return result
}

export function reorderWorkbenchOrder(
  rawConfig: AgentWorkbenchConfig | null | undefined,
  reorderedSubsetIds: readonly string[]
): AgentWorkbenchConfig {
  const config = normalizeWorkbenchConfig(rawConfig)
  return {
    ...config,
    order: reorderSubsetIds(config.order, reorderedSubsetIds)
  }
}

export function moveToolByDelta(
  rawConfig: AgentWorkbenchConfig | null | undefined,
  toolId: string,
  delta: -1 | 1,
  scopeIds: readonly string[]
): AgentWorkbenchConfig {
  const config = normalizeWorkbenchConfig(rawConfig)
  const current = dedupeStrings(scopeIds)
  const index = current.indexOf(toolId)
  if (index === -1) return config
  const targetIndex = index + delta
  if (targetIndex < 0 || targetIndex >= current.length) return config

  const swapped = [...current]
  ;[swapped[index], swapped[targetIndex]] = [swapped[targetIndex], swapped[index]]
  return reorderWorkbenchOrder(config, swapped)
}

export function reorderPinnedTools(
  rawConfig: AgentWorkbenchConfig | null | undefined,
  reorderedPinnedSubset: readonly string[]
): AgentWorkbenchConfig {
  const config = normalizeWorkbenchConfig(rawConfig)
  return {
    ...config,
    pinnedIds: reorderSubsetIds(config.pinnedIds, reorderedPinnedSubset)
  }
}

export function movePinnedToolByDelta(
  rawConfig: AgentWorkbenchConfig | null | undefined,
  toolId: string,
  delta: -1 | 1,
  scopePinnedIds: readonly string[]
): AgentWorkbenchConfig {
  const config = normalizeWorkbenchConfig(rawConfig)
  const current = dedupeStrings(scopePinnedIds)
  const index = current.indexOf(toolId)
  if (index === -1) return config
  const targetIndex = index + delta
  if (targetIndex < 0 || targetIndex >= current.length) return config

  const swapped = [...current]
  ;[swapped[index], swapped[targetIndex]] = [swapped[targetIndex], swapped[index]]
  return reorderPinnedTools(config, swapped)
}

export function togglePinTool(
  rawConfig: AgentWorkbenchConfig | null | undefined,
  toolId: string
): AgentWorkbenchConfig {
  const config = normalizeWorkbenchConfig(rawConfig)
  const currentlyPinned = config.pinnedIds.includes(toolId)
  if (currentlyPinned) {
    return {
      ...config,
      pinnedIds: config.pinnedIds.filter((id) => id !== toolId)
    }
  }
  return {
    ...config,
    hiddenIds: config.hiddenIds.filter((id) => id !== toolId),
    pinnedIds: [...config.pinnedIds, toolId]
  }
}

export function setToolHidden(
  rawConfig: AgentWorkbenchConfig | null | undefined,
  toolId: string,
  hidden: boolean
): AgentWorkbenchConfig {
  const config = normalizeWorkbenchConfig(rawConfig)
  if (hidden) {
    return {
      ...config,
      hiddenIds: config.hiddenIds.includes(toolId) ? config.hiddenIds : [...config.hiddenIds, toolId],
      pinnedIds: config.pinnedIds.filter((id) => id !== toolId)
    }
  }
  return {
    ...config,
    hiddenIds: config.hiddenIds.filter((id) => id !== toolId)
  }
}

export function setDockPositionConfig(
  rawConfig: AgentWorkbenchConfig | null | undefined,
  dockPosition: AgentWorkbenchDockPosition
): AgentWorkbenchConfig {
  const config = normalizeWorkbenchConfig(rawConfig)
  return {
    ...config,
    dockPosition
  }
}

/**
 * Tracks baseline and newly installed plugin tool IDs so built-ins and already-present
 * plugins never trigger a "New" badge while dynamically added plugins do once.
 */
export function detectNewlyInstalledToolIds(
  seenToolIds: readonly string[] | null | undefined,
  eligibleToolIds: readonly string[],
  allPluginToolIds: readonly string[] = []
): {
  nextSeenToolIds: string[]
  newlyInstalledIds: string[]
} {
  if (!seenToolIds) {
    return {
      nextSeenToolIds: Array.from(new Set([...WORKBENCH_BUILTIN_TOOL_IDS, ...allPluginToolIds, ...eligibleToolIds])),
      newlyInstalledIds: []
    }
  }

  const seenSet = new Set(seenToolIds)
  const newlyInstalledIds: string[] = []
  for (const id of eligibleToolIds) {
    if (WORKBENCH_BUILTIN_TOOL_SET.has(id) || seenSet.has(id) || newlyInstalledIds.includes(id)) continue
    newlyInstalledIds.push(id)
  }

  return {
    nextSeenToolIds:
      newlyInstalledIds.length > 0 ? Array.from(new Set([...seenToolIds, ...newlyInstalledIds])) : [...seenToolIds],
    newlyInstalledIds
  }
}

/**
 * Computes which pinned shortcuts remain inline vs overflow into the menu when toolbar width shrinks.
 * Leftmost pins overflow first while both groups preserve saved pin order.
 */
export function computeToolbarPinOverflow<T>(
  pinnedTools: readonly T[],
  availableWidth: number | null,
  options?: {
    pinWidth?: number
    overflowWidth?: number
    gap?: number
  }
): {
  visiblePins: T[]
  overflowPins: T[]
} {
  if (pinnedTools.length === 0) {
    return { visiblePins: [], overflowPins: [] }
  }
  if (availableWidth === null || !Number.isFinite(availableWidth)) {
    return { visiblePins: [...pinnedTools], overflowPins: [] }
  }

  const pinWidth = options?.pinWidth ?? 26
  const overflowWidth = options?.overflowWidth ?? 26
  const gap = options?.gap ?? 2
  const count = pinnedTools.length
  const totalNeeded = count * pinWidth + Math.max(0, count - 1) * gap

  if (availableWidth >= totalNeeded) {
    return { visiblePins: [...pinnedTools], overflowPins: [] }
  }

  const budgetAfterTrigger = Math.max(0, availableWidth - overflowWidth - gap)
  const maxVisible =
    budgetAfterTrigger < pinWidth ? 0 : Math.min(count - 1, Math.floor((budgetAfterTrigger + gap) / (pinWidth + gap)))
  const overflowCount = Math.max(1, count - maxVisible)

  return {
    overflowPins: pinnedTools.slice(0, overflowCount),
    visiblePins: pinnedTools.slice(overflowCount)
  }
}

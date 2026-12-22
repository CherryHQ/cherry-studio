import { isEqual } from 'es-toolkit/compat'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import {
  FS_READ_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  MCP_RESOURCE_LIST_TOOL_NAME,
  MCP_RESOURCE_READ_TOOL_NAME,
  PROVIDER_WEB_SEARCH_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME
} from '@shared/ai/builtinTools'
import type { CherryMessagePart } from '@shared/data/types/message'

import { isToolCallError, type ToolCallView } from '../tools/model/toolCallView'
import { AgentToolsType } from '../tools/shared/agentToolTypes'
import type { ToolRenderItem } from '../tools/toolResponse'

export type ToolActivityBucket = 'edit' | 'shell' | 'read' | 'search' | 'web' | 'subagent' | 'extension' | 'silent'

export interface ToolGroupDigest {
  total: number
  errorCount: number
  cancelledCount: number
  readPaths: readonly string[]
  readAnonCount: number
  searchCount: number
  webCount: number
  waitingItem?: ToolRenderItem
  waitingCount: number
  runningCount: number
  deniedCount: number
  runningItem?: ToolRenderItem
  lastCompletedItem?: ToolRenderItem
}

export type ToolDisplayFold =
  | { kind: 'single'; key: string; item: ToolRenderItem }
  | { kind: 'explore'; key: string; digest: ToolGroupDigest; items: ToolRenderItem[] }

export type DigestTranslateFn = (key: string, options?: Record<string, unknown>) => string

const EMPTY_PATHS: readonly string[] = Object.freeze([])

export const EMPTY_TOOL_GROUP_DIGEST: ToolGroupDigest = Object.freeze({
  total: 0,
  errorCount: 0,
  cancelledCount: 0,
  readPaths: EMPTY_PATHS,
  readAnonCount: 0,
  searchCount: 0,
  webCount: 0,
  runningCount: 0,
  deniedCount: 0,
  waitingCount: 0
})

function normalizePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replaceAll('\\', '/')
  return trimmed || undefined
}

function collectNormalizedPaths(values: readonly (unknown | undefined)[]): readonly string[] {
  const seen = new Set<string>()
  for (const value of values) {
    const normalized = normalizePath(value)
    if (normalized) seen.add(normalized)
  }
  return seen.size > 0 ? Array.from(seen) : EMPTY_PATHS
}

function extractArgFilePaths(args: unknown): readonly string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return EMPTY_PATHS
  const record = args as Record<string, unknown>
  return collectNormalizedPaths([
    record.file_path,
    record.filePath,
    record.path,
    record.target_file,
    record.notebook_path
  ])
}

function extractCanonicalReadPaths(canonical: CanonicalToolCall, args: unknown): readonly string[] {
  if (canonical.kind === 'read') {
    const direct = normalizePath(canonical.filePath)
    return direct ? [direct] : extractArgFilePaths(args)
  }
  if (canonical.kind === 'generic') {
    const fromLocations = (canonical.locations ?? []).map((loc) => loc.path)
    const paths = collectNormalizedPaths(fromLocations)
    return paths.length > 0 ? paths : extractArgFilePaths(args)
  }
  if (canonical.kind === 'custom') {
    return extractCanonicalReadPaths(canonical.fallback, args)
  }
  return extractArgFilePaths(args)
}

function extractCanonicalEditPaths(canonical: CanonicalToolCall, args: unknown): readonly string[] {
  if (canonical.kind === 'write' || canonical.kind === 'edit' || canonical.kind === 'multi_edit') {
    const direct = normalizePath(canonical.filePath)
    return direct ? [direct] : extractArgFilePaths(args)
  }
  if (canonical.kind === 'generic') {
    const blockPaths = (canonical.blocks ?? []).map((block) => (block.type === 'diff' ? block.path : undefined))
    const locationPaths = canonical.category === 'file' ? (canonical.locations ?? []).map((loc) => loc.path) : []
    const paths = collectNormalizedPaths([...(canonical.writtenPaths ?? []), ...blockPaths, ...locationPaths])
    return paths.length > 0 ? paths : extractArgFilePaths(args)
  }
  if (canonical.kind === 'custom') {
    return extractCanonicalEditPaths(canonical.fallback, args)
  }
  return extractArgFilePaths(args)
}

function classifyCanonicalBucket(canonical: CanonicalToolCall): ToolActivityBucket {
  switch (canonical.kind) {
    case 'write':
    case 'edit':
    case 'multi_edit':
      return 'edit'
    case 'shell':
    case 'shell_output':
      return 'shell'
    case 'read':
      return 'read'
    case 'grep':
    case 'glob':
      return 'search'
    case 'web_search':
    case 'web_fetch':
      return 'web'
    case 'subagent':
      return 'subagent'
    case 'subagent_control':
      return canonical.action === 'list' ? 'silent' : 'subagent'
    case 'todo_write':
    case 'exit_plan_mode':
    case 'task_control':
      return 'silent'
    case 'ask_user_question':
    case 'skill':
      return 'extension'
    case 'generic': {
      if ((canonical.writtenPaths?.length ?? 0) > 0 || canonical.blocks?.some((block) => block.type === 'diff')) {
        return 'edit'
      }
      switch (canonical.category) {
        case 'file':
          return 'read'
        case 'shell':
          return 'shell'
        case 'search':
          return 'search'
        case 'web':
          return 'web'
        case 'subagent':
          return 'subagent'
        case 'plan':
          return 'silent'
        default:
          return 'extension'
      }
    }
    case 'custom':
      return classifyCanonicalBucket(canonical.fallback)
  }
}

function classifyLegacyBucket(toolName: string): ToolActivityBucket {
  switch (toolName) {
    case AgentToolsType.Write:
    case AgentToolsType.Edit:
    case AgentToolsType.MultiEdit:
    case AgentToolsType.NotebookEdit:
      return 'edit'
    case AgentToolsType.Bash:
    case AgentToolsType.BashOutput:
      return 'shell'
    case AgentToolsType.Read:
    case AgentToolsType.ReadMcpResource:
    case FS_READ_TOOL_NAME:
    case KB_READ_TOOL_NAME:
    case READ_FILE_TOOL_NAME:
    case MCP_RESOURCE_READ_TOOL_NAME:
      return 'read'
    case 'LS':
    case AgentToolsType.Grep:
    case AgentToolsType.Glob:
    case AgentToolsType.Search:
    case AgentToolsType.ToolSearch:
    case AgentToolsType.ListMcpResources:
    case KB_LIST_TOOL_NAME:
    case KB_SEARCH_TOOL_NAME:
    case MCP_RESOURCE_LIST_TOOL_NAME:
      return 'search'
    case AgentToolsType.WebSearch:
    case AgentToolsType.WebFetch:
    case PROVIDER_WEB_SEARCH_TOOL_NAME:
    case WEB_SEARCH_TOOL_NAME:
    case WEB_FETCH_TOOL_NAME:
      return 'web'
    case AgentToolsType.Agent:
    case AgentToolsType.Task:
    case AgentToolsType.SendMessage:
      return 'subagent'
    case AgentToolsType.TodoWrite:
    case AgentToolsType.ExitPlanMode:
    case AgentToolsType.TaskCreate:
    case AgentToolsType.TaskGet:
    case AgentToolsType.TaskUpdate:
    case AgentToolsType.TaskList:
    case AgentToolsType.TaskOutput:
    case AgentToolsType.TaskStop:
      return 'silent'
    default:
      return 'extension'
  }
}

export function classifyToolActivity(view: ToolCallView): {
  bucket: ToolActivityBucket
  paths: readonly string[]
} {
  const canonical = view.canonical
  const bucket = canonical ? classifyCanonicalBucket(canonical) : classifyLegacyBucket(view.identity.displayName)
  if (bucket === 'edit') {
    return {
      bucket,
      paths: canonical ? extractCanonicalEditPaths(canonical, view.input) : extractArgFilePaths(view.input)
    }
  }
  if (bucket === 'read') {
    return {
      bucket,
      paths: canonical ? extractCanonicalReadPaths(canonical, view.input) : extractArgFilePaths(view.input)
    }
  }
  return { bucket, paths: EMPTY_PATHS }
}

function mergePaths(left: readonly string[], right: readonly string[]): readonly string[] {
  if (left.length === 0) return right
  if (right.length === 0) return left
  if (right.length === 1 && left.includes(right[0])) return left
  const merged = new Set(left)
  let changed = false
  for (const path of right) {
    if (!merged.has(path)) {
      merged.add(path)
      changed = true
    }
  }
  return changed ? Array.from(merged) : left
}

export function mergeToolGroupDigest(left: ToolGroupDigest, right: ToolGroupDigest): ToolGroupDigest {
  if (left.total === 0) return right
  if (right.total === 0) return left

  return {
    total: left.total + right.total,
    errorCount: left.errorCount + right.errorCount,
    cancelledCount: left.cancelledCount + right.cancelledCount,
    readPaths: mergePaths(left.readPaths, right.readPaths),
    readAnonCount: left.readAnonCount + right.readAnonCount,
    searchCount: left.searchCount + right.searchCount,
    webCount: left.webCount + right.webCount,
    waitingItem: right.waitingItem ?? left.waitingItem,
    waitingCount: left.waitingCount + right.waitingCount,
    deniedCount: left.deniedCount + right.deniedCount,
    runningCount: left.runningCount + right.runningCount,
    runningItem: right.runningItem ?? left.runningItem,
    lastCompletedItem: right.lastCompletedItem ?? left.lastCompletedItem
  }
}

export function digestToolItem(item: ToolRenderItem): ToolGroupDigest {
  return digestToolItems([item])
}

export function digestToolItems(items: readonly ToolRenderItem[]): ToolGroupDigest {
  if (!items.length) return EMPTY_TOOL_GROUP_DIGEST
  const digest = { ...EMPTY_TOOL_GROUP_DIGEST, total: items.length }
  const reads = new Set<string>()
  for (const item of items) {
    const { view } = item
    const { bucket, paths } = classifyToolActivity(view)
    if (bucket === 'read') {
      if (!paths.length) digest.readAnonCount++
      for (const path of paths) reads.add(path)
    } else if (bucket === 'web') digest.webCount++
    else if (bucket === 'search') digest.searchCount++
    if (isToolCallError(view)) digest.errorCount++
    else
      switch (view.execution.phase) {
        case 'awaiting-approval':
          digest.waitingCount++
          digest.waitingItem = item
          break
        case 'running':
        case 'streaming-input':
          digest.runningCount++
          digest.runningItem = item
          break
        case 'done':
          digest.lastCompletedItem = item
          break
        case 'denied':
          digest.deniedCount++
          break
        case 'aborted':
          digest.cancelledCount++
      }
  }
  if (reads.size) digest.readPaths = Array.from(reads)
  return digest
}

// Only a later success for the same operation resolves a failed attempt.
export function digestCompletedTools(items: readonly ToolRenderItem[]): ToolGroupDigest {
  const digest = digestToolItems(items)
  if (!digest.errorCount) return digest
  let failures: ToolCallView[] = []
  for (const { view } of items) {
    if (isToolCallError(view)) failures.push(view)
    else if (failures.length && view.execution.phase === 'done') {
      failures = failures.filter(
        (failed) =>
          failed.identity.wireName !== view.identity.wireName ||
          failed.identity.mcp?.serverId !== view.identity.mcp?.serverId ||
          !isEqual(failed.input, view.input)
      )
    }
  }
  return { ...digest, errorCount: failures.length }
}

export function formatExploreFoldTitle(digest: ToolGroupDigest, t: DigestTranslateFn): string {
  if (digest.webCount) return t('message.tools.digest.webLookups', { count: digest.webCount })
  if (digest.readAnonCount) return t('message.tools.groupHeader', { count: digest.total })
  const readCount = digest.readPaths.length
  const searchCount = digest.searchCount
  if (readCount > 0 && searchCount > 0) {
    return `${t('message.tools.digest.exploredFiles', { count: readCount })}${t('message.tools.digest.separator')}${t('message.tools.digest.searches', { count: searchCount })}`
  }
  if (readCount > 0) {
    return t('message.tools.digest.readFiles', { count: readCount })
  }
  if (searchCount > 0) {
    return t('message.tools.digest.searches', { count: searchCount })
  }
  return t('message.tools.groupHeader', { count: digest.total })
}

export function explorationKind(item: ToolRenderItem) {
  const { phase } = item.view.execution
  if ((phase !== 'done' && phase !== 'running') || isToolCallError(item.view)) return
  const { bucket } = classifyToolActivity(item.view)
  if (bucket === 'web') return 'web'
  if (bucket === 'read' || bucket === 'search') return 'local'
  return undefined
}

export function foldToolItems(items: readonly ToolRenderItem[]): ToolDisplayFold[] {
  const folds: ToolDisplayFold[] = []
  for (let i = 0; i < items.length;) {
    const item = items[i]
    const kind = explorationKind(item)
    let end = i + 1
    while (kind && end < items.length && explorationKind(items[end]) === kind) end++
    if (!kind) {
      folds.push({ kind: 'single', key: item.id, item })
    } else {
      const group = items.slice(i, end)
      folds.push({ kind: 'explore', key: item.id, items: group, digest: digestToolItems(group) })
    }
    i = end
  }
  return folds
}

export function isStreamingThinkingPart(part: CherryMessagePart | undefined): boolean {
  return part?.type === 'reasoning' && part.state === 'streaming'
}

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

import { isToolCallDenied, isToolCallError, type ToolCallView } from '../tools/model/toolCallView'
import { AgentToolsType } from '../tools/shared/agentToolTypes'
import { toolPhaseToStatus, type ToolStatus } from '../tools/shared/GenericTools'
import type { ToolRenderItem } from '../tools/toolResponse'

export type ToolActivityBucket = 'edit' | 'shell' | 'read' | 'search' | 'web' | 'subagent' | 'extension' | 'silent'

export type ToolActivityStatus = ToolStatus

export interface ToolGroupDigest {
  total: number
  visibleCount: number
  errorCount: number
  cancelledCount: number
  readPaths: readonly string[]
  readAnonCount: number
  editedPaths: readonly string[]
  editAnonCount: number
  searchCount: number
  shellCount: number
  webCount: number
  subagentCount: number
  extensionCount: number
  planCount: number
  firstVisibleItem?: ToolRenderItem
  lastVisibleItem?: ToolRenderItem
  waitingItem?: ToolRenderItem
  waitingCount: number
  runningItem?: ToolRenderItem
}

export type ToolDisplayFold =
  | { kind: 'single'; key: string; item: ToolRenderItem }
  | { kind: 'intent'; key: string; title: string; items: ToolRenderItem[] }
  | { kind: 'explore'; key: string; digest: ToolGroupDigest; items: ToolRenderItem[] }

export type DigestTranslateFn = (key: string, options?: Record<string, unknown>) => string

const EMPTY_PATHS: readonly string[] = Object.freeze([])

export const EMPTY_TOOL_GROUP_DIGEST: ToolGroupDigest = Object.freeze({
  total: 0,
  visibleCount: 0,
  errorCount: 0,
  cancelledCount: 0,
  readPaths: EMPTY_PATHS,
  readAnonCount: 0,
  editedPaths: EMPTY_PATHS,
  editAnonCount: 0,
  searchCount: 0,
  shellCount: 0,
  webCount: 0,
  subagentCount: 0,
  extensionCount: 0,
  planCount: 0,
  waitingCount: 0
})

/** What the model said the call is for; DeepSeek models are offered an `intent` argument because they call tools silently. */
export function getToolIntent(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const intent = (args as Record<string, unknown>).intent
  return typeof intent === 'string' && intent.trim() ? intent.trim() : undefined
}

export function hasToolIntent(item: ToolRenderItem): boolean {
  return getToolIntent(item.view.input) !== undefined
}

export function getToolItemEffectiveStatus(item: ToolRenderItem): ToolActivityStatus {
  const phase = item.view.execution.phase
  if (phase === 'done' && isToolCallError(item.view)) return 'error'
  return toolPhaseToStatus(phase)
}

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

interface DigestBuilder {
  total: number
  visibleCount: number
  errorCount: number
  cancelledCount: number
  readPathSet: Set<string>
  readAnonCount: number
  editedPathSet: Set<string>
  editAnonCount: number
  searchCount: number
  shellCount: number
  webCount: number
  subagentCount: number
  extensionCount: number
  planCount: number
  firstVisibleItem?: ToolRenderItem
  lastVisibleItem?: ToolRenderItem
  waitingItem?: ToolRenderItem
  waitingCount: number
  runningItem?: ToolRenderItem
}

function createDigestBuilder(): DigestBuilder {
  return {
    total: 0,
    visibleCount: 0,
    errorCount: 0,
    cancelledCount: 0,
    readPathSet: new Set(),
    readAnonCount: 0,
    editedPathSet: new Set(),
    editAnonCount: 0,
    searchCount: 0,
    shellCount: 0,
    webCount: 0,
    subagentCount: 0,
    extensionCount: 0,
    planCount: 0,
    waitingCount: 0
  }
}

function appendItemToDigestBuilder(builder: DigestBuilder, item: ToolRenderItem): void {
  const { view } = item
  const { bucket, paths } = classifyToolActivity(view)
  const effectiveStatus = getToolItemEffectiveStatus(item)
  const isError = isToolCallError(view)
  const isCancelled = effectiveStatus === 'cancelled'
  const isWaiting = effectiveStatus === 'waiting'
  const isRunning = effectiveStatus === 'invoking' || effectiveStatus === 'streaming'
  const isVisible = bucket !== 'silent'

  builder.total += 1
  if (isVisible) {
    builder.visibleCount += 1
    builder.firstVisibleItem ??= item
    builder.lastVisibleItem = item
  }
  if (isError) builder.errorCount += 1
  if (isCancelled) builder.cancelledCount += 1
  if (isWaiting) {
    builder.waitingCount += 1
    builder.waitingItem = item
  }
  if (isRunning) builder.runningItem = item

  switch (bucket) {
    case 'read':
      if (paths.length === 0) {
        builder.readAnonCount += 1
      } else {
        for (const path of paths) builder.readPathSet.add(path)
      }
      break
    case 'edit':
      if (isToolCallDenied(view)) break
      if (paths.length === 0) {
        builder.editAnonCount += 1
      } else {
        for (const path of paths) builder.editedPathSet.add(path)
      }
      break
    case 'search':
      builder.searchCount += 1
      break
    case 'shell':
      if (!isToolCallDenied(view)) builder.shellCount += 1
      break
    case 'web':
      builder.webCount += 1
      break
    case 'subagent':
      builder.subagentCount += 1
      break
    case 'extension':
      builder.extensionCount += 1
      break
    case 'silent':
      builder.planCount += 1
      break
  }
}

function finalizeDigestBuilder(builder: DigestBuilder): ToolGroupDigest {
  if (builder.total === 0) return EMPTY_TOOL_GROUP_DIGEST
  return {
    total: builder.total,
    visibleCount: builder.visibleCount,
    errorCount: builder.errorCount,
    cancelledCount: builder.cancelledCount,
    readPaths: builder.readPathSet.size > 0 ? Array.from(builder.readPathSet) : EMPTY_PATHS,
    readAnonCount: builder.readAnonCount,
    editedPaths: builder.editedPathSet.size > 0 ? Array.from(builder.editedPathSet) : EMPTY_PATHS,
    editAnonCount: builder.editAnonCount,
    searchCount: builder.searchCount,
    shellCount: builder.shellCount,
    webCount: builder.webCount,
    subagentCount: builder.subagentCount,
    extensionCount: builder.extensionCount,
    planCount: builder.planCount,
    firstVisibleItem: builder.firstVisibleItem,
    lastVisibleItem: builder.lastVisibleItem,
    waitingItem: builder.waitingItem,
    waitingCount: builder.waitingCount,
    runningItem: builder.runningItem
  }
}

export function isToolItemError(view: ToolCallView): boolean {
  return isToolCallError(view)
}

export function digestToolItem(item: ToolRenderItem): ToolGroupDigest {
  const { view } = item
  const { bucket, paths } = classifyToolActivity(view)
  const effectiveStatus = getToolItemEffectiveStatus(item)
  const isError = isToolCallError(view)
  const isCancelled = effectiveStatus === 'cancelled'
  const isWaiting = effectiveStatus === 'waiting'
  const isRunning = effectiveStatus === 'invoking' || effectiveStatus === 'streaming'
  const isVisible = bucket !== 'silent'
  const isDenied = isToolCallDenied(view)
  const isCountedEdit = bucket === 'edit' && !isDenied

  return {
    total: 1,
    visibleCount: isVisible ? 1 : 0,
    errorCount: isError ? 1 : 0,
    cancelledCount: isCancelled ? 1 : 0,
    readPaths: bucket === 'read' ? paths : EMPTY_PATHS,
    readAnonCount: bucket === 'read' && paths.length === 0 ? 1 : 0,
    editedPaths: isCountedEdit ? paths : EMPTY_PATHS,
    editAnonCount: isCountedEdit && paths.length === 0 ? 1 : 0,
    searchCount: bucket === 'search' ? 1 : 0,
    shellCount: bucket === 'shell' && !isDenied ? 1 : 0,
    webCount: bucket === 'web' ? 1 : 0,
    subagentCount: bucket === 'subagent' ? 1 : 0,
    extensionCount: bucket === 'extension' ? 1 : 0,
    planCount: bucket === 'silent' ? 1 : 0,
    firstVisibleItem: isVisible ? item : undefined,
    lastVisibleItem: isVisible ? item : undefined,
    waitingItem: isWaiting ? item : undefined,
    waitingCount: isWaiting ? 1 : 0,
    runningItem: isRunning ? item : undefined
  }
}

export function mergeToolGroupDigest(left: ToolGroupDigest, right: ToolGroupDigest): ToolGroupDigest {
  if (left.total === 0) return right
  if (right.total === 0) return left

  return {
    total: left.total + right.total,
    visibleCount: left.visibleCount + right.visibleCount,
    errorCount: left.errorCount + right.errorCount,
    cancelledCount: left.cancelledCount + right.cancelledCount,
    readPaths: mergePaths(left.readPaths, right.readPaths),
    readAnonCount: left.readAnonCount + right.readAnonCount,
    editedPaths: mergePaths(left.editedPaths, right.editedPaths),
    editAnonCount: left.editAnonCount + right.editAnonCount,
    searchCount: left.searchCount + right.searchCount,
    shellCount: left.shellCount + right.shellCount,
    webCount: left.webCount + right.webCount,
    subagentCount: left.subagentCount + right.subagentCount,
    extensionCount: left.extensionCount + right.extensionCount,
    planCount: left.planCount + right.planCount,
    firstVisibleItem: left.firstVisibleItem ?? right.firstVisibleItem,
    lastVisibleItem: right.lastVisibleItem ?? left.lastVisibleItem,
    waitingItem: right.waitingItem ?? left.waitingItem,
    waitingCount: left.waitingCount + right.waitingCount,
    runningItem: right.runningItem ?? left.runningItem
  }
}

export function digestToolItems(items: readonly ToolRenderItem[]): ToolGroupDigest {
  if (items.length === 0) return EMPTY_TOOL_GROUP_DIGEST
  const builder = createDigestBuilder()
  for (const item of items) {
    appendItemToDigestBuilder(builder, item)
  }
  return finalizeDigestBuilder(builder)
}

export function getDigestReadCount(digest: ToolGroupDigest): number {
  return digest.readPaths.length + digest.readAnonCount
}

export function getDigestEditCount(digest: ToolGroupDigest): number {
  return digest.editedPaths.length + digest.editAnonCount
}

type DigestBucketKey = Exclude<ToolActivityBucket, 'silent'>

interface DigestSegment {
  bucket: DigestBucketKey
  count: number
  label: string
}

const CORE_CODING_TRIPLE_A = new Set<DigestBucketKey>(['edit', 'shell', 'read'])
const CORE_CODING_TRIPLE_B = new Set<DigestBucketKey>(['edit', 'read', 'search'])

export function formatToolGroupDigest(
  digest: ToolGroupDigest,
  t: DigestTranslateFn
): { summary?: string; errorLabel?: string } {
  const errorLabel =
    digest.errorCount > 0 ? t('message.tools.digest.failedCount', { count: digest.errorCount }) : undefined

  if (digest.visibleCount === 0) {
    const hasEffectivePlanUpdate = digest.planCount > 0 && digest.errorCount + digest.cancelledCount < digest.planCount
    return {
      summary: hasEffectivePlanUpdate ? t('message.tools.digest.updatedPlan') : undefined,
      errorLabel
    }
  }

  // Preserve the specific semantic title when only a single visible tool call occurred.
  if (digest.visibleCount === 1) {
    return { summary: undefined, errorLabel }
  }

  const editCount = getDigestEditCount(digest)
  const readCount = getDigestReadCount(digest)
  const segments: DigestSegment[] = []

  if (editCount > 0) {
    segments.push({
      bucket: 'edit',
      count: editCount,
      label: t('message.tools.digest.editedFiles', { count: editCount })
    })
  }
  if (digest.shellCount > 0) {
    segments.push({
      bucket: 'shell',
      count: digest.shellCount,
      label: t('message.tools.digest.ranCommands', { count: digest.shellCount })
    })
  }
  if (readCount > 0) {
    segments.push({
      bucket: 'read',
      count: readCount,
      label: t('message.tools.digest.readFiles', { count: readCount })
    })
  }
  if (digest.searchCount > 0) {
    segments.push({
      bucket: 'search',
      count: digest.searchCount,
      label: t('message.tools.digest.searches', { count: digest.searchCount })
    })
  }
  if (digest.webCount > 0) {
    segments.push({
      bucket: 'web',
      count: digest.webCount,
      label: t('message.tools.digest.webLookups', { count: digest.webCount })
    })
  }
  if (digest.subagentCount > 0) {
    segments.push({
      bucket: 'subagent',
      count: digest.subagentCount,
      label: t('message.tools.digest.subagents', { count: digest.subagentCount })
    })
  }
  if (digest.extensionCount > 0) {
    segments.push({
      bucket: 'extension',
      count: digest.extensionCount,
      label: t('message.tools.digest.extensions', { count: digest.extensionCount })
    })
  }

  if (segments.length === 0) {
    return { summary: undefined, errorLabel }
  }

  const separator = t('message.tools.digest.separator')
  if (segments.length <= 2) {
    return {
      summary: segments.map((segment) => segment.label).join(separator),
      errorLabel
    }
  }

  if (
    segments.length === 3 &&
    (segments.every((segment) => CORE_CODING_TRIPLE_A.has(segment.bucket)) ||
      segments.every((segment) => CORE_CODING_TRIPLE_B.has(segment.bucket)))
  ) {
    return {
      summary: segments.map((segment) => segment.label).join(separator),
      errorLabel
    }
  }

  const head = `${segments[0].label}${separator}${segments[1].label}`
  const remainingSteps = segments.slice(2).reduce((sum, segment) => sum + segment.count, 0)
  return {
    summary: remainingSteps > 0 ? `${head}${t('message.tools.digest.moreSteps', { count: remainingSteps })}` : head,
    errorLabel
  }
}

export function formatExploreFoldTitle(digest: ToolGroupDigest, t: DigestTranslateFn): string {
  const readCount = getDigestReadCount(digest)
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

export function isExploreFoldableTool(
  item: ToolRenderItem,
  hasIntentFn: (item: ToolRenderItem) => boolean = hasToolIntent
): boolean {
  if (hasIntentFn(item)) return false
  if (item.view.execution.phase !== 'done') return false
  if (isToolCallError(item.view)) return false
  const { bucket } = classifyToolActivity(item.view)
  return bucket === 'read' || bucket === 'search'
}

export function foldToolItems(
  items: readonly ToolRenderItem[],
  options: {
    getIntentTitle: (item: ToolRenderItem) => string | undefined
  }
): ToolDisplayFold[] {
  const folds: ToolDisplayFold[] = []

  type Accumulator =
    | { kind: 'intent'; title: string; items: ToolRenderItem[] }
    | { kind: 'explore'; builder: DigestBuilder; items: ToolRenderItem[] }

  let current: Accumulator | undefined

  const flush = () => {
    if (!current) return
    if (current.items.length === 1) {
      const only = current.items[0]
      folds.push({ kind: 'single', key: only.id, item: only })
    } else if (current.kind === 'intent') {
      folds.push({ kind: 'intent', key: current.items[0].id, title: current.title, items: current.items })
    } else {
      folds.push({
        kind: 'explore',
        key: current.items[0].id,
        digest: finalizeDigestBuilder(current.builder),
        items: current.items
      })
    }
    current = undefined
  }

  for (const item of items) {
    const intentTitle = options.getIntentTitle(item)
    if (intentTitle) {
      if (current?.kind === 'intent' && current.title === intentTitle) {
        current.items.push(item)
      } else {
        flush()
        current = { kind: 'intent', title: intentTitle, items: [item] }
      }
      continue
    }

    if (isExploreFoldableTool(item, hasToolIntent)) {
      if (current?.kind === 'explore') {
        current.items.push(item)
        appendItemToDigestBuilder(current.builder, item)
      } else {
        flush()
        const builder = createDigestBuilder()
        appendItemToDigestBuilder(builder, item)
        current = { kind: 'explore', builder, items: [item] }
      }
      continue
    }

    flush()
    folds.push({ kind: 'single', key: item.id, item })
  }

  flush()
  return folds
}

export function isStreamingThinkingPart(part: CherryMessagePart | undefined): boolean {
  return part?.type === 'reasoning' && part.state === 'streaming'
}

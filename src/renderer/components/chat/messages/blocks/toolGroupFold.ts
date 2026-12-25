import type { TFunction } from 'i18next'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'

import { isToolCallError, toolDisplayTitle, type ToolCallView } from '../tools/model/toolCallView'
import type { ToolRenderItem } from '../tools/toolResponse'
import {
  getCachedShellCommandProgram,
  type ShellCommandClassificationInput,
  type ShellCommandDialect
} from './shellCommandProgram'
import { classifyToolActivity } from './toolGroupDigest'

export type ToolSubFoldKind =
  | { readonly type: 'explore' }
  | { readonly type: 'web' }
  | { readonly type: 'mcp'; readonly serverId: string; readonly serverName: string; readonly connector?: string }
  | { readonly type: 'shell'; readonly program: string }

export interface ToolSubFoldSummary {
  readonly kind: ToolSubFoldKind
  readonly key: string
  readonly total: number
  readonly runningCount: number
  readonly activeDetail?: string
  readonly readCount: number
  readonly readPaths: readonly string[]
  readonly readAnonCount: number
  readonly searchCount: number
  readonly searchQueries: readonly string[]
  readonly webCount: number
  readonly webTargets: readonly string[]
  readonly mcpToolNames: readonly string[]
  readonly shellDetails: readonly string[]
}

export type ToolDisplayFold =
  | { readonly kind: 'single'; readonly key: string; readonly item: ToolRenderItem }
  | {
      readonly kind: 'subfold'
      readonly key: string
      readonly items: readonly ToolRenderItem[]
      readonly summary: ToolSubFoldSummary
    }

const EMPTY_LIST: readonly string[] = Object.freeze([])
const MAX_PREVIEW_SAMPLES = 8
const MAX_DISPLAY_PREVIEWS = 3
const MAX_LABEL_LENGTH = 28
const MAX_SHELL_COMMAND_LENGTH = 16 * 1024

function truncateLabel(value: string, maxLength = MAX_LABEL_LENGTH): string {
  const trimmed = value.trim()
  if (trimmed.length <= maxLength) return trimmed
  return `${trimmed.slice(0, maxLength - 1)}…`
}

export function basenameOfPath(rawPath: string): string {
  const normalized = rawPath.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  if (!normalized) return rawPath.trim()
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}

function getStringField(args: unknown, keys: readonly string[]): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const record = args as Record<string, unknown>
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function extractSearchQuery(canonical: CanonicalToolCall | undefined, input: unknown): string | undefined {
  if (canonical) {
    if (canonical.kind === 'grep' && canonical.pattern?.trim()) return truncateLabel(canonical.pattern)
    if (canonical.kind === 'glob' && canonical.pattern?.trim()) return truncateLabel(canonical.pattern)
    if (canonical.kind === 'custom') return extractSearchQuery(canonical.fallback, input)
  }
  const value = getStringField(input, ['pattern', 'query', 'glob', 'search', 'keyword', 'q', 'path'])
  return value ? truncateLabel(value) : undefined
}

function formatCompactUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim()
  if (!trimmed) return undefined
  try {
    const url = new URL(trimmed)
    const host = url.hostname.replace(/^www\./i, '')
    const segments = url.pathname.split('/').filter(Boolean)
    const tail = segments.at(-1)
    if (tail && host.length + tail.length + 1 <= MAX_LABEL_LENGTH) return `${host}/${tail}`
    return truncateLabel(tail ? `${host}/…/${tail}` : host)
  } catch {
    return truncateLabel(trimmed)
  }
}

function extractWebTarget(canonical: CanonicalToolCall | undefined, input: unknown): string | undefined {
  if (canonical) {
    if (canonical.kind === 'web_search' && canonical.query?.trim()) return truncateLabel(canonical.query)
    if (canonical.kind === 'web_fetch' && canonical.url?.trim()) return formatCompactUrl(canonical.url)
    if (canonical.kind === 'custom') return extractWebTarget(canonical.fallback, input)
  }
  const query = getStringField(input, ['query', 'q', 'search_term', 'keyword'])
  if (query) return truncateLabel(query)
  const url = getStringField(input, ['url', 'uri', 'href'])
  if (url) return formatCompactUrl(url)
  return undefined
}

function extractShellCommandText(canonical: CanonicalToolCall | undefined, input: unknown): string | undefined {
  if (canonical) {
    if (canonical.kind === 'shell' && canonical.command?.trim()) return canonical.command
    if (canonical.kind === 'custom') return extractShellCommandText(canonical.fallback, input)
  }
  return getStringField(input, ['command', 'cmd'])
}

function detectShellDialect(view: ToolCallView): ShellCommandDialect {
  const wire = view.identity.wireName.toLowerCase()
  const display = view.identity.displayName.toLowerCase()
  const rawName = view.canonical?.kind === 'shell' ? (view.canonical.rawName?.toLowerCase() ?? '') : ''
  if (wire.includes('powershell') || display.includes('powershell') || rawName.includes('powershell')) {
    return 'powershell'
  }
  return 'bash'
}

function hasTrailingBackgroundOperator(trimmed: string): boolean {
  // Reject commands ending with an unescaped single `&` (not `&&` or `2>&1`).
  return /(?:^|[^&>])&\s*$/.test(trimmed)
}

function extractClassifiableShellCommand(
  view: ToolCallView,
  isBackground: boolean,
  bucket: ReturnType<typeof classifyToolActivity>['bucket']
): ShellCommandClassificationInput | undefined {
  if (isBackground || isToolCallError(view) || view.execution.phase !== 'done') return undefined
  if (bucket !== 'shell') return undefined
  const command = extractShellCommandText(view.canonical, view.input)?.trim()
  // Reject multi-line scripts, trailing background `&`, and payloads exceeding the IPC schema limit.
  if (!command || command.length > MAX_SHELL_COMMAND_LENGTH || /[\r\n]/.test(command)) return undefined
  const dialect = detectShellDialect(view)
  if (dialect === 'bash' && hasTrailingBackgroundOperator(command)) return undefined
  return { command, dialect }
}

/** Extracts the shell command & dialect eligible for main-process tree-sitter classification. */
export function extractClassifiableShellInput(
  view: ToolCallView,
  isBackground = false
): ShellCommandClassificationInput | undefined {
  if (isBackground || isToolCallError(view) || view.execution.phase !== 'done') return undefined
  return extractClassifiableShellCommand(view, isBackground, classifyToolActivity(view).bucket)
}

/**
 * Collects classifiable shell commands that belong to a contiguous run of 2+
 * completed non-background shell items. Isolated singletons can never fold.
 */
export function collectAdjacentShellInputs(
  items: readonly ToolRenderItem[],
  isBackgroundItem?: (item: ToolRenderItem) => boolean
): ShellCommandClassificationInput[] {
  const result: ShellCommandClassificationInput[] = []
  let pendingFirst: ShellCommandClassificationInput | undefined
  let inRun = false

  for (const item of items) {
    const shell = extractClassifiableShellInput(item.view, isBackgroundItem?.(item) ?? false)
    if (!shell) {
      pendingFirst = undefined
      inRun = false
      continue
    }
    if (inRun) {
      result.push(shell)
    } else if (pendingFirst) {
      result.push(pendingFirst, shell)
      pendingFirst = undefined
      inRun = true
    } else {
      pendingFirst = shell
    }
  }

  return result
}

function dedupeLimited(values: readonly string[], limit?: number): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (!value || seen.has(value)) continue
    seen.add(value)
    result.push(value)
    if (limit !== undefined && result.length >= limit) break
  }
  return result
}

function mergeUnique(left: readonly string[], right: readonly string[], limit?: number): readonly string[] {
  if (!left.length) return limit ? right.slice(0, limit) : right
  if (!right.length) return left
  if (limit !== undefined && left.length >= limit) return left
  if (right.length === 1 && left.includes(right[0])) return left
  const seen = new Set(left)
  let next: string[] | undefined
  for (const item of right) {
    if (seen.has(item)) continue
    if (limit !== undefined && seen.size >= limit) break
    seen.add(item)
    next ??= [...left]
    next.push(item)
  }
  return next ?? left
}

export function getToolSubFoldKey(kind: ToolSubFoldKind): string {
  switch (kind.type) {
    case 'explore':
      return 'explore'
    case 'web':
      return 'web'
    case 'mcp':
      return `mcp:${kind.serverId}`
    case 'shell':
      return `shell:${kind.program}`
  }
}

function isRunningPhase(phase: ToolCallView['execution']['phase']): boolean {
  return phase === 'running' || phase === 'streaming-input'
}

function summarizeNonShellSubFold(
  view: ToolCallView,
  activity: ReturnType<typeof classifyToolActivity>,
  running: boolean
): ToolSubFoldSummary | undefined {
  const { bucket, paths } = activity

  if (bucket === 'read' || bucket === 'search') {
    const kind: ToolSubFoldKind = { type: 'explore' }
    const isRead = bucket === 'read'
    const query = isRead ? undefined : extractSearchQuery(view.canonical, view.input)
    const activeDetail = running ? (isRead ? (paths[0] ? basenameOfPath(paths[0]) : undefined) : query) : undefined
    return {
      kind,
      key: getToolSubFoldKey(kind),
      total: 1,
      runningCount: running ? 1 : 0,
      ...(activeDetail ? { activeDetail } : {}),
      readCount: isRead ? 1 : 0,
      readPaths: isRead ? paths : EMPTY_LIST,
      readAnonCount: isRead && paths.length === 0 ? 1 : 0,
      searchCount: isRead ? 0 : 1,
      searchQueries: query ? [query] : EMPTY_LIST,
      webCount: 0,
      webTargets: EMPTY_LIST,
      mcpToolNames: EMPTY_LIST,
      shellDetails: EMPTY_LIST
    }
  }

  if (bucket === 'web') {
    const kind: ToolSubFoldKind = { type: 'web' }
    const target = extractWebTarget(view.canonical, view.input)
    return {
      kind,
      key: getToolSubFoldKey(kind),
      total: 1,
      runningCount: running ? 1 : 0,
      ...(running && target ? { activeDetail: target } : {}),
      readCount: 0,
      readPaths: EMPTY_LIST,
      readAnonCount: 0,
      searchCount: 0,
      searchQueries: EMPTY_LIST,
      webCount: 1,
      webTargets: target ? [target] : EMPTY_LIST,
      mcpToolNames: EMPTY_LIST,
      shellDetails: EMPTY_LIST
    }
  }

  if (bucket === 'extension' && view.identity.mcp?.serverId) {
    const { serverId, serverName, connector, title, toolName } = view.identity.mcp
    const kind: ToolSubFoldKind = {
      type: 'mcp',
      serverId,
      serverName: serverName || serverId,
      ...(connector ? { connector } : {})
    }
    const label = truncateLabel(title || toolName || view.identity.displayName)
    return {
      kind,
      key: getToolSubFoldKey(kind),
      total: 1,
      runningCount: running ? 1 : 0,
      ...(running && label ? { activeDetail: label } : {}),
      readCount: 0,
      readPaths: EMPTY_LIST,
      readAnonCount: 0,
      searchCount: 0,
      searchQueries: EMPTY_LIST,
      webCount: 0,
      webTargets: EMPTY_LIST,
      mcpToolNames: label ? [label] : EMPTY_LIST,
      shellDetails: EMPTY_LIST
    }
  }

  return undefined
}

/** Whether a tool item may be grouped into a commentary stretch fold. */
export function isToolStretchFoldEligible(item: ToolRenderItem, isBackground = false): boolean {
  if (isBackground) return false
  const { view } = item
  if (isToolCallError(view)) return false
  const { phase } = view.execution
  if (phase === 'awaiting-approval' || phase === 'denied' || phase === 'aborted') return false
  if (view.canonical?.kind === 'ask_user_question') return false
  const activity = classifyToolActivity(view)
  if (activity.bucket === 'shell') {
    return Boolean(extractClassifiableShellCommand(view, isBackground, 'shell'))
  }
  return Boolean(summarizeNonShellSubFold(view, activity, isRunningPhase(phase)))
}

/**
 * Pure classification for the incremental addressed layout tree: non-shell foldable
 * tools merge directly as `subfold`, while completed single-line shell tools group into
 * a `shell-run` that only classifies via IPC when 2+ shells are contiguous and expanded.
 */
export function classifyAddressedProcessTool(
  item: ToolRenderItem,
  isBackground = false
): { readonly kind: 'shell-run' } | { readonly kind: 'subfold'; readonly summary: ToolSubFoldSummary } | undefined {
  if (isBackground) return undefined
  const { view } = item
  if (isToolCallError(view)) return undefined

  const { phase } = view.execution
  if (phase === 'awaiting-approval' || phase === 'denied' || phase === 'aborted') return undefined
  if (view.canonical?.kind === 'ask_user_question') return undefined

  const activity = classifyToolActivity(view)
  if (activity.bucket === 'shell') {
    return extractClassifiableShellCommand(view, isBackground, 'shell') ? { kind: 'shell-run' } : undefined
  }

  const summary = summarizeNonShellSubFold(view, activity, isRunningPhase(phase))
  return summary ? { kind: 'subfold', summary } : undefined
}

/**
 * Classifies a tool item into its mergeable sub-fold summary, or returns `undefined`
 * when the item must remain standalone (edits, subagents, errors, approvals,
 * background commands, active shell commands, or mixed/opaque shell scripts).
 */
export function summarizeToolSubFoldItem(item: ToolRenderItem, isBackground = false): ToolSubFoldSummary | undefined {
  if (isBackground) return undefined
  const { view } = item
  if (isToolCallError(view)) return undefined

  const { phase } = view.execution
  if (phase === 'awaiting-approval' || phase === 'denied' || phase === 'aborted') return undefined
  if (view.canonical?.kind === 'ask_user_question') return undefined

  const activity = classifyToolActivity(view)
  if (activity.bucket === 'shell') {
    // Keep live foreground shell rows standalone so users can inspect running command output.
    const shellInput = extractClassifiableShellCommand(view, isBackground, 'shell')
    if (!shellInput) return undefined
    const extracted = getCachedShellCommandProgram(shellInput.command, shellInput.dialect)
    if (!extracted) return undefined
    const kind: ToolSubFoldKind = { type: 'shell', program: extracted.program }
    return {
      kind,
      key: getToolSubFoldKey(kind),
      total: 1,
      runningCount: 0,
      readCount: 0,
      readPaths: EMPTY_LIST,
      readAnonCount: 0,
      searchCount: 0,
      searchQueries: EMPTY_LIST,
      webCount: 0,
      webTargets: EMPTY_LIST,
      mcpToolNames: EMPTY_LIST,
      shellDetails: extracted.detail ? [extracted.detail] : EMPTY_LIST
    }
  }

  return summarizeNonShellSubFold(view, activity, isRunningPhase(phase))
}

export function canMergeToolSubFolds(left: ToolSubFoldSummary, right: ToolSubFoldSummary): boolean {
  return left.key === right.key
}

/** Associative monoid merge for adjacent compatible sub-fold summaries. */
export function mergeToolSubFoldSummary(left: ToolSubFoldSummary, right: ToolSubFoldSummary): ToolSubFoldSummary {
  return {
    kind: left.kind,
    key: left.key,
    total: left.total + right.total,
    runningCount: left.runningCount + right.runningCount,
    activeDetail: right.activeDetail ?? left.activeDetail,
    readCount: left.readCount + right.readCount,
    readPaths: mergeUnique(left.readPaths, right.readPaths),
    readAnonCount: left.readAnonCount + right.readAnonCount,
    searchCount: left.searchCount + right.searchCount,
    searchQueries: mergeUnique(left.searchQueries, right.searchQueries, MAX_PREVIEW_SAMPLES),
    webCount: left.webCount + right.webCount,
    webTargets: mergeUnique(left.webTargets, right.webTargets, MAX_PREVIEW_SAMPLES),
    mcpToolNames: mergeUnique(left.mcpToolNames, right.mcpToolNames, MAX_PREVIEW_SAMPLES),
    shellDetails: mergeUnique(left.shellDetails, right.shellDetails, MAX_PREVIEW_SAMPLES)
  }
}

function appendUnique(target: Set<string>, values: readonly string[], limit?: number): void {
  for (const value of values) {
    if (limit !== undefined && target.size >= limit) return
    target.add(value)
  }
}

function mergeRunSummaries(summaries: readonly ToolSubFoldSummary[]): ToolSubFoldSummary {
  if (summaries.length === 1) return summaries[0]
  if (summaries.length === 2) return mergeToolSubFoldSummary(summaries[0], summaries[1])

  const first = summaries[0]
  let total = 0
  let runningCount = 0
  let activeDetail: string | undefined
  let readCount = 0
  let readAnonCount = 0
  let searchCount = 0
  let webCount = 0
  const readPaths = new Set<string>()
  const searchQueries = new Set<string>()
  const webTargets = new Set<string>()
  const mcpToolNames = new Set<string>()
  const shellDetails = new Set<string>()

  for (const item of summaries) {
    total += item.total
    runningCount += item.runningCount
    if (item.activeDetail !== undefined) activeDetail = item.activeDetail
    readCount += item.readCount
    readAnonCount += item.readAnonCount
    searchCount += item.searchCount
    webCount += item.webCount
    appendUnique(readPaths, item.readPaths)
    appendUnique(searchQueries, item.searchQueries, MAX_PREVIEW_SAMPLES)
    appendUnique(webTargets, item.webTargets, MAX_PREVIEW_SAMPLES)
    appendUnique(mcpToolNames, item.mcpToolNames, MAX_PREVIEW_SAMPLES)
    appendUnique(shellDetails, item.shellDetails, MAX_PREVIEW_SAMPLES)
  }

  return {
    kind: first.kind,
    key: first.key,
    total,
    runningCount,
    ...(activeDetail !== undefined ? { activeDetail } : {}),
    readCount,
    readPaths: readPaths.size ? Array.from(readPaths) : EMPTY_LIST,
    readAnonCount,
    searchCount,
    searchQueries: searchQueries.size ? Array.from(searchQueries) : EMPTY_LIST,
    webCount,
    webTargets: webTargets.size ? Array.from(webTargets) : EMPTY_LIST,
    mcpToolNames: mcpToolNames.size ? Array.from(mcpToolNames) : EMPTY_LIST,
    shellDetails: shellDetails.size ? Array.from(shellDetails) : EMPTY_LIST
  }
}

/** Groups adjacent compatible items into sub-folds. Singleton runs stay ungrouped (`kind: 'single'`). */
export function foldToolItems(
  items: readonly ToolRenderItem[],
  isBackgroundItem?: (item: ToolRenderItem) => boolean
): ToolDisplayFold[] {
  const folds: ToolDisplayFold[] = []
  let index = 0
  while (index < items.length) {
    const first = items[index]
    const firstSummary = summarizeToolSubFoldItem(first, isBackgroundItem?.(first) ?? false)
    if (!firstSummary) {
      folds.push({ kind: 'single', key: first.id, item: first })
      index++
      continue
    }

    const runSummaries: ToolSubFoldSummary[] = [firstSummary]
    let end = index + 1
    while (end < items.length) {
      const next = items[end]
      const nextSummary = summarizeToolSubFoldItem(next, isBackgroundItem?.(next) ?? false)
      if (!nextSummary || !canMergeToolSubFolds(firstSummary, nextSummary)) break
      runSummaries.push(nextSummary)
      end++
    }

    if (end - index === 1) {
      folds.push({ kind: 'single', key: first.id, item: first })
    } else {
      folds.push({
        kind: 'subfold',
        key: first.id,
        items: items.slice(index, end),
        summary: mergeRunSummaries(runSummaries)
      })
    }
    index = end
  }
  return folds
}

function formatPreviewList(
  samples: readonly string[],
  totalUniqueCount = samples.length,
  maxItems = MAX_DISPLAY_PREVIEWS
): string | undefined {
  if (!samples.length) return undefined
  const shown = samples.slice(0, maxItems)
  const remaining = Math.max(0, totalUniqueCount - shown.length)
  const joined = shown.join(', ')
  return remaining > 0 ? `${joined} +${remaining}` : joined
}

export function formatToolSubFoldDisplay(
  summary: ToolSubFoldSummary,
  t: TFunction,
  firstItem?: ToolRenderItem
): { primary: string; preview?: string } {
  const { kind } = summary

  if (kind.type === 'explore') {
    const uniqueFileCount = summary.readPaths.length
    const effectiveReadCount = uniqueFileCount + summary.readAnonCount
    const readFileNames: string[] = []
    const seenNames = new Set<string>()
    for (const filePath of summary.readPaths) {
      const name = basenameOfPath(filePath)
      if (!name || seenNames.has(name)) continue
      seenNames.add(name)
      readFileNames.push(name)
      if (readFileNames.length >= MAX_DISPLAY_PREVIEWS) break
    }

    if (summary.searchCount === 0) {
      if (uniqueFileCount === 1 && summary.readAnonCount === 0 && summary.readCount >= 2) {
        return {
          primary: t('message.tools.digest.readFileSections', {
            file: basenameOfPath(summary.readPaths[0]),
            count: summary.readCount
          })
        }
      }
      const primary =
        effectiveReadCount > 0
          ? t('message.tools.digest.readFiles', { count: effectiveReadCount })
          : t('message.tools.groupHeader', { count: summary.total })
      const preview =
        summary.runningCount > 0 && summary.activeDetail
          ? summary.activeDetail
          : formatPreviewList(readFileNames, uniqueFileCount)
      return { primary, ...(preview ? { preview } : {}) }
    }

    if (summary.readCount === 0) {
      const primary = t('message.tools.digest.searches', { count: summary.searchCount })
      const preview =
        summary.runningCount > 0 && summary.activeDetail
          ? summary.activeDetail
          : formatPreviewList(summary.searchQueries, summary.searchQueries.length)
      return { primary, ...(preview ? { preview } : {}) }
    }

    const readPart =
      effectiveReadCount > 0 ? t('message.tools.digest.readFiles', { count: effectiveReadCount }) : undefined
    const searchPart = t('message.tools.digest.searches', { count: summary.searchCount })
    const primary = readPart ? `${readPart}${t('message.tools.digest.separator')}${searchPart}` : searchPart
    const mixedSamples = dedupeLimited(
      [...readFileNames.slice(0, 2), ...summary.searchQueries.slice(0, 1)],
      MAX_DISPLAY_PREVIEWS
    )
    const preview =
      summary.runningCount > 0 && summary.activeDetail
        ? summary.activeDetail
        : formatPreviewList(mixedSamples, mixedSamples.length)
    return { primary, ...(preview ? { preview } : {}) }
  }

  if (kind.type === 'web') {
    const primary = t('message.tools.digest.webLookups', { count: summary.webCount })
    const preview =
      summary.runningCount > 0 && summary.activeDetail
        ? summary.activeDetail
        : formatPreviewList(summary.webTargets, summary.webTargets.length)
    return { primary, ...(preview ? { preview } : {}) }
  }

  if (kind.type === 'shell') {
    const primary = t('message.tools.digest.shellProgramCommands', {
      program: kind.program,
      count: summary.total
    })
    const preview = formatPreviewList(summary.shellDetails, summary.shellDetails.length)
    return { primary, ...(preview ? { preview } : {}) }
  }

  // kind.type === 'mcp'
  if (summary.mcpToolNames.length === 1) {
    const toolLabel = firstItem ? toolDisplayTitle(firstItem.view.identity, t) : summary.mcpToolNames[0]
    return {
      primary: t('message.tools.digest.mcpToolCalls', {
        server: kind.serverName,
        tool: toolLabel,
        count: summary.total
      })
    }
  }
  const primary = t('message.tools.digest.mcpServerCalls', {
    server: kind.serverName,
    count: summary.total
  })
  const preview =
    summary.runningCount > 0 && summary.activeDetail
      ? summary.activeDetail
      : formatPreviewList(summary.mcpToolNames, summary.mcpToolNames.length)
  return { primary, ...(preview ? { preview } : {}) }
}

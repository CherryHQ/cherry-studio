import { isPlainRecord, nonEmptyString } from '@cherrystudio/agent-runtime/tools'
import type {
  CanonicalToolCall,
  GenericToolCall,
  SubagentControlAction,
  ToolCallStatus,
  ToolContentBlock
} from '@cherrystudio/agent-runtime/tools'

import type {
  CodexToolThreadItem,
  CollabAgentState,
  CollabAgentTool,
  CommandAction,
  FileUpdateChange,
  PatchChangeKind
} from './protocol'

export type { CodexToolThreadItem }
export type CodexBuiltinToolType = CodexToolThreadItem['type']

export interface ProjectCodexToolOptions {
  output?: unknown
  failed?: boolean
  complete?: boolean
  liveOutput?: string
}

type CommandExecutionItem = Extract<CodexToolThreadItem, { type: 'commandExecution' }>
type FileChangeItem = Extract<CodexToolThreadItem, { type: 'fileChange' }>
type McpToolCallItem = Extract<CodexToolThreadItem, { type: 'mcpToolCall' }>
type DynamicToolCallItem = Extract<CodexToolThreadItem, { type: 'dynamicToolCall' }>
type WebSearchThreadItem = Extract<CodexToolThreadItem, { type: 'webSearch' }>
type ImageViewItem = Extract<CodexToolThreadItem, { type: 'imageView' }>
type CollabAgentItem = Extract<CodexToolThreadItem, { type: 'collabAgentToolCall' }>
type SubAgentActivityItem = Extract<CodexToolThreadItem, { type: 'subAgentActivity' }>
type ImageGenerationThreadItem = Extract<CodexToolThreadItem, { type: 'imageGeneration' }>

function truncateText(text: string | null | undefined, max = 96): string | undefined {
  if (!text) return undefined
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  if (collapsed.length <= max) return collapsed
  let end = max - 1
  const last = collapsed.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${collapsed.slice(0, end)}…`
}

function stripShellWrapper(command: string): string {
  const match = /^(?:\/[\w./-]*\/)?(?:zsh|bash|sh)\s+-lc\s+([\s\S]+)$/.exec(command.trim())
  if (!match) return command.trim()
  const inner = match[1].trim()
  if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
    return inner.slice(1, -1)
  }
  return inner
}

function mapCodexStatus(status: unknown, complete?: boolean, failed?: boolean): ToolCallStatus {
  if (failed || status === 'failed' || status === 'declined' || status === 'interrupted') return 'failed'
  if (complete || status === 'completed') return 'completed'
  return 'in_progress'
}

const CODEX_UNIFIED_DIFF_HUNK_LINE_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/
const CODEX_UNIFIED_DIFF_HEADER_RE = new RegExp(CODEX_UNIFIED_DIFF_HUNK_LINE_RE.source, 'm')

type CodexParsedDiffHunk = {
  oldText?: string
  newText: string
  oldStartLine?: number
  newStartLine?: number
}

function buildCodexDiffHunk(
  current: { oldLines: string[]; newLines: string[]; oldStartLine?: number; newStartLine?: number },
  kind: PatchChangeKind['type']
): CodexParsedDiffHunk {
  const oldText = current.oldLines.join('\n')
  return {
    ...(oldText.length > 0 && { oldText }),
    newText: kind === 'delete' ? '' : current.newLines.join('\n'),
    ...(current.oldStartLine !== undefined && { oldStartLine: current.oldStartLine }),
    ...(kind !== 'delete' && current.newStartLine !== undefined && { newStartLine: current.newStartLine })
  }
}

function parseCodexUnifiedDiff(diffText: string, kind: PatchChangeKind['type']): CodexParsedDiffHunk[] | null {
  if (!CODEX_UNIFIED_DIFF_HEADER_RE.test(diffText)) return null
  const lines = diffText.split(/\r?\n/)
  const hunks: CodexParsedDiffHunk[] = []
  let current: {
    oldLines: string[]
    newLines: string[]
    oldRemaining: number
    newRemaining: number
    oldStartLine?: number
    newStartLine?: number
  } | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const headerMatch = CODEX_UNIFIED_DIFF_HUNK_LINE_RE.exec(line)
    if (headerMatch) {
      if (current) hunks.push(buildCodexDiffHunk(current, kind))
      const oldStart = Number.parseInt(headerMatch[1], 10)
      const oldCount = headerMatch[2] !== undefined ? Number.parseInt(headerMatch[2], 10) : 1
      const newStart = Number.parseInt(headerMatch[3], 10)
      const newCount = headerMatch[4] !== undefined ? Number.parseInt(headerMatch[4], 10) : 1
      current = {
        oldLines: [],
        newLines: [],
        oldRemaining: oldCount,
        newRemaining: newCount,
        ...(oldStart >= 1 && { oldStartLine: oldStart }),
        ...(newStart >= 1 && { newStartLine: newStart })
      }
      continue
    }
    if (!current) continue
    if (i === lines.length - 1 && line === '') continue
    if (line === '\\ No newline at end of file') continue
    // End the active hunk at a new file header without dropping deleted `-- ` or added `++ ` lines inside a hunk.
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('Index: ') ||
      (current.oldRemaining === 0 &&
        current.newRemaining === 0 &&
        line.startsWith('--- ') &&
        lines[i + 1]?.startsWith('+++ ') &&
        CODEX_UNIFIED_DIFF_HUNK_LINE_RE.test(lines[i + 2] ?? ''))
    ) {
      hunks.push(buildCodexDiffHunk(current, kind))
      current = null
      continue
    }
    if (line.startsWith('-')) {
      current.oldLines.push(line.slice(1))
      if (current.oldRemaining > 0) current.oldRemaining--
    } else if (line.startsWith('+')) {
      current.newLines.push(line.slice(1))
      if (current.newRemaining > 0) current.newRemaining--
    } else {
      const text = line.startsWith(' ') ? line.slice(1) : line
      current.oldLines.push(text)
      current.newLines.push(text)
      if (current.oldRemaining > 0) current.oldRemaining--
      if (current.newRemaining > 0) current.newRemaining--
    }
  }

  if (current) hunks.push(buildCodexDiffHunk(current, kind))
  return hunks.length > 0 ? hunks : null
}

function codexFileChangeDiffHunks(diff: string, kind: PatchChangeKind['type']): CodexParsedDiffHunk[] {
  const parsed = parseCodexUnifiedDiff(diff, kind)
  if (parsed) return parsed
  if (kind === 'delete') return [{ oldText: diff, newText: '', oldStartLine: 1 }]
  if (kind === 'add') return [{ newText: diff, newStartLine: 1 }]
  return [{ newText: diff }]
}

function formatCommandExecution(
  item: CommandExecutionItem,
  outputItem: CommandExecutionItem | undefined,
  options: ProjectCodexToolOptions
): CanonicalToolCall {
  const rawCommand = nonEmptyString(item.command) ?? ''
  const command = stripShellWrapper(rawCommand)
  const cwd = nonEmptyString(item.cwd)
  const actions: CommandAction[] = item.commandActions

  const textOutput =
    nonEmptyString(outputItem?.aggregatedOutput ?? item.aggregatedOutput) ?? nonEmptyString(options.liveOutput)
  const exitCode = outputItem?.exitCode ?? item.exitCode ?? undefined
  const status = mapCodexStatus(outputItem?.status ?? item.status, options.complete, options.failed)

  if (actions.length === 1 && actions[0].type === 'read') {
    const filePath = nonEmptyString(actions[0].path)
    if (filePath) {
      return {
        kind: 'read',
        rawName: 'commandExecution',
        title: filePath,
        status,
        filePath,
        ...(textOutput && { output: textOutput })
      }
    }
  }

  if (
    actions.length > 1 &&
    actions.every((action): action is Extract<CommandAction, { type: 'read' }> => action.type === 'read')
  ) {
    const locations = actions.flatMap((action) => {
      const targetPath = nonEmptyString(action.path)
      return targetPath ? [{ path: targetPath }] : []
    })
    return {
      kind: 'generic',
      name: 'commandExecution',
      title: `Read ${locations.length} files`,
      category: 'file',
      status,
      locations,
      args: { ...(rawCommand && { command: rawCommand }), ...(cwd && { cwd }) },
      ...(textOutput && { output: textOutput })
    }
  }

  const searchActions = actions.filter(
    (action): action is Extract<CommandAction, { type: 'listFiles' | 'search' }> =>
      action.type === 'listFiles' || action.type === 'search'
  )
  if (actions.length > 0 && searchActions.length === actions.length) {
    const firstQuery = searchActions
      .map((action) => (action.type === 'search' ? nonEmptyString(action.query) : undefined))
      .find(Boolean)
    const firstPath = searchActions.map((action) => nonEmptyString(action.path)).find(Boolean)
    if (searchActions.every((action) => action.type === 'search') && firstQuery) {
      return {
        kind: 'grep',
        rawName: 'commandExecution',
        title: truncateText(firstQuery) ?? 'Search',
        status,
        pattern: firstQuery,
        ...(firstPath && { path: firstPath }),
        ...(textOutput && { output: textOutput })
      }
    }
    const locations = searchActions.flatMap((action) => {
      const targetPath = nonEmptyString(action.path)
      return targetPath ? [{ path: targetPath }] : []
    })
    return {
      kind: 'glob',
      rawName: 'commandExecution',
      title: truncateText(firstQuery ?? firstPath) ?? 'Search files',
      status,
      ...(firstQuery && { pattern: firstQuery }),
      ...(firstPath && { path: firstPath }),
      ...(!firstPath && locations.length > 0 && { path: locations[0].path }),
      ...(textOutput && { output: textOutput })
    }
  }

  return {
    kind: 'shell',
    rawName: 'commandExecution',
    title: truncateText(command) ?? 'Run command',
    status,
    command: command || rawCommand,
    ...(cwd && { cwd }),
    ...((textOutput !== undefined || exitCode !== undefined) && {
      terminal: {
        id: item.id,
        ...(textOutput !== undefined && { output: textOutput }),
        ...(exitCode !== undefined && { exitCode })
      }
    }),
    ...(textOutput !== undefined && { output: textOutput })
  }
}

function formatFileChange(
  item: FileChangeItem,
  outputItem: FileChangeItem | undefined,
  options: ProjectCodexToolOptions
): CanonicalToolCall {
  const changes: FileUpdateChange[] = outputItem?.changes?.length ? outputItem.changes : item.changes
  const status = mapCodexStatus(outputItem?.status ?? item.status, options.complete, options.failed)

  const parsedChanges: Array<{
    path: string
    kind: PatchChangeKind['type']
    hunks: Array<{ oldText?: string; newText: string; oldStartLine?: number; newStartLine?: number }>
    hasDiff: boolean
  }> = []

  for (const change of changes) {
    const filePath = nonEmptyString(change.path)
    if (!filePath) continue
    const hasDiff = change.diff.length > 0
    const hunks = hasDiff ? codexFileChangeDiffHunks(change.diff, change.kind.type) : [{ newText: '' }]
    parsedChanges.push({ path: filePath, kind: change.kind.type, hunks, hasDiff })
  }

  if (parsedChanges.length === 1) {
    const only = parsedChanges[0]
    if (only.kind === 'add') {
      return {
        kind: 'write',
        rawName: 'fileChange',
        title: only.path,
        status,
        filePath: only.path,
        ...(only.hasDiff && { content: only.hunks.map((h) => h.newText).join('\n') })
      }
    }
    if (only.kind === 'update' && only.hasDiff) {
      if (only.hunks.length > 1) {
        return {
          kind: 'multi_edit',
          rawName: 'fileChange',
          title: only.path,
          status,
          filePath: only.path,
          edits: only.hunks.map((h) => ({
            oldString: h.oldText ?? '',
            newString: h.newText,
            ...(h.oldStartLine !== undefined && { oldStartLine: h.oldStartLine }),
            ...(h.newStartLine !== undefined && { newStartLine: h.newStartLine })
          }))
        }
      }
      const single = only.hunks[0]
      return {
        kind: 'edit',
        rawName: 'fileChange',
        title: only.path,
        status,
        filePath: only.path,
        oldString: single?.oldText ?? '',
        newString: single?.newText ?? '',
        ...(single?.oldStartLine !== undefined && { oldStartLine: single.oldStartLine }),
        ...(single?.newStartLine !== undefined && { newStartLine: single.newStartLine })
      }
    }
  }

  const locations = Array.from(new Set(parsedChanges.map((change) => change.path))).map((p) => ({ path: p }))
  const writtenPaths = Array.from(new Set(parsedChanges.filter((c) => c.kind !== 'delete').map((c) => c.path)))
  const blocks: ToolContentBlock[] = parsedChanges
    .filter((change) => change.hasDiff)
    .flatMap((change) =>
      change.hunks.map((hunk) => ({
        type: 'diff' as const,
        path: change.path,
        // Codex Add can overwrite an existing file without returning its previous contents.
        ...(change.kind === 'add' && { changeKind: 'unknown' as const }),
        ...(change.kind === 'delete' && { changeKind: 'deleted' as const }),
        ...(hunk.oldText !== undefined && { oldText: hunk.oldText }),
        newText: hunk.newText,
        ...(hunk.oldStartLine !== undefined && { oldStartLine: hunk.oldStartLine }),
        ...(hunk.newStartLine !== undefined && { newStartLine: hunk.newStartLine })
      }))
    )
  const isDeleteOnly = parsedChanges.length > 0 && parsedChanges.every((c) => c.kind === 'delete')

  return {
    kind: 'generic',
    name: 'fileChange',
    title:
      locations.length === 1
        ? locations[0].path
        : locations.length > 1
          ? `Edit ${locations.length} files`
          : 'Edit files',
    category: 'file',
    status,
    ...(locations.length > 0 && { locations }),
    ...((writtenPaths.length > 0 || isDeleteOnly) && { writtenPaths }),
    ...(blocks.length > 0 && { blocks }),
    args: locations.length > 0 ? { files: locations.map((l) => l.path) } : {},
    ...(options.complete && { output: { status: outputItem?.status ?? item.status ?? status } })
  }
}

function formatMcpToolCall(
  item: McpToolCallItem,
  outputItem: McpToolCallItem | undefined,
  options: ProjectCodexToolOptions
): GenericToolCall {
  const server = nonEmptyString(item.server) ?? 'mcp'
  const tool = nonEmptyString(item.tool) ?? 'tool'
  const status = mapCodexStatus(outputItem?.status ?? item.status, options.complete, options.failed)
  const rawOutput =
    status === 'failed'
      ? (outputItem?.error ?? item.error ?? outputItem?.result ?? item.result)
      : (outputItem?.result ?? item.result ?? (options.complete ? options.output : undefined))

  return {
    kind: 'generic',
    name: `${server}:${tool}`,
    title: `${server} · ${tool}`,
    category: 'other',
    status,
    args: item.arguments ?? {},
    ...(rawOutput !== undefined && rawOutput !== null && { output: rawOutput })
  }
}

function formatDynamicToolCall(
  item: DynamicToolCallItem,
  outputItem: DynamicToolCallItem | undefined,
  options: ProjectCodexToolOptions
): GenericToolCall {
  const namespace = nonEmptyString(item.namespace)
  const tool = nonEmptyString(item.tool) ?? 'tool'
  const fullName = namespace ? `${namespace}:${tool}` : tool
  const title = namespace ? `${namespace} · ${tool}` : tool
  const failed = options.failed || outputItem?.success === false || item.success === false
  const status = mapCodexStatus(outputItem?.status ?? item.status, options.complete, failed)
  const contentItems = outputItem?.contentItems ?? item.contentItems

  return {
    kind: 'generic',
    name: fullName,
    title,
    category: 'other',
    status,
    args: item.arguments ?? {},
    ...(contentItems != null && { output: contentItems })
  }
}

function formatWebSearch(
  item: WebSearchThreadItem,
  outputItem: WebSearchThreadItem | undefined,
  options: ProjectCodexToolOptions
): CanonicalToolCall {
  const query = nonEmptyString(item.query)
  const actionUrl =
    item.action && (item.action.type === 'openPage' || item.action.type === 'findInPage')
      ? nonEmptyString(item.action.url)
      : undefined
  const status = mapCodexStatus(undefined, options.complete || Boolean(outputItem?.results?.length), options.failed)
  const results = outputItem?.results ?? item.results

  if (item.action && (item.action.type === 'openPage' || item.action.type === 'findInPage') && actionUrl) {
    return {
      kind: 'web_fetch',
      rawName: 'webSearch',
      title: truncateText(actionUrl ?? query) ?? 'Web Fetch',
      status,
      url: actionUrl,
      ...(query && { prompt: query }),
      ...(results != null && { output: results })
    }
  }

  return {
    kind: 'web_search',
    rawName: 'webSearch',
    title: truncateText(query ?? actionUrl) ?? 'Web Search',
    status,
    ...(query && { query }),
    ...(results != null && { output: results })
  }
}

function formatImageView(item: ImageViewItem, options: ProjectCodexToolOptions): CanonicalToolCall {
  const targetPath = nonEmptyString(item.path)
  return {
    kind: 'read',
    rawName: 'imageView',
    title: targetPath ?? 'View image',
    status: mapCodexStatus(undefined, options.complete, options.failed),
    ...(targetPath && { filePath: targetPath })
  }
}

function formatImageGeneration(
  item: ImageGenerationThreadItem,
  outputItem: ImageGenerationThreadItem | undefined,
  options: ProjectCodexToolOptions
): GenericToolCall {
  const resolved = outputItem ?? item
  const title = truncateText(resolved.revisedPrompt) ?? nonEmptyString(resolved.savedPath) ?? 'Generate image'
  const status = mapCodexStatus(resolved.status, options.complete, options.failed || resolved.failure !== null)
  const locations = resolved.savedPath ? [{ path: resolved.savedPath }] : undefined

  return {
    kind: 'generic',
    name: 'imageGeneration',
    title,
    category: 'other',
    status,
    ...(locations && { locations, writtenPaths: [locations[0].path] }),
    args: { ...(resolved.revisedPrompt && { prompt: resolved.revisedPrompt }) },
    ...(resolved.failure !== null
      ? { output: resolved.failure }
      : 'result' in resolved
        ? { output: resolved.result }
        : {})
  }
}

function collabToolDisplayTitle(tool: CollabAgentTool, prompt: string | undefined): string {
  switch (tool) {
    case 'spawnAgent':
      return truncateText(prompt, 72) ?? 'Spawn subagent'
    case 'wait':
      return 'Wait for subagents'
    case 'sendInput':
    case 'sendMessage':
    case 'followupTask':
      return truncateText(prompt, 72) ?? 'Message subagent'
    case 'resumeAgent':
      return 'Resume subagent'
    case 'interruptAgent':
      return 'Interrupt subagent'
    case 'closeAgent':
      return 'Close subagent'
    case 'listAgents':
      return 'List subagents'
    default: {
      const _exhaustive: never = tool
      return _exhaustive
    }
  }
}

function formatCollabAgentToolCall(
  item: CollabAgentItem,
  outputItem: CollabAgentItem | undefined,
  options: ProjectCodexToolOptions
): CanonicalToolCall {
  const prompt = nonEmptyString(item.prompt)
  const model = nonEmptyString(item.model)
  const receiverThreadIds = (
    outputItem?.receiverThreadIds?.length ? outputItem.receiverThreadIds : item.receiverThreadIds
  ).filter(Boolean)
  const states: Partial<Record<string, CollabAgentState>> | undefined =
    outputItem?.agentsStates && Object.keys(outputItem.agentsStates).length > 0
      ? outputItem.agentsStates
      : Object.keys(item.agentsStates).length > 0
        ? item.agentsStates
        : undefined
  const status = mapCodexStatus(outputItem?.status ?? item.status, options.complete, options.failed)

  if (item.tool === 'spawnAgent') {
    return {
      kind: 'subagent',
      rawName: item.tool,
      title: collabToolDisplayTitle(item.tool, prompt),
      status,
      ...(prompt && { description: collabToolDisplayTitle(item.tool, prompt), prompt }),
      ...(model && { model }),
      ...(receiverThreadIds.length === 1 && { sessionId: receiverThreadIds[0] }),
      ...(states && { output: states })
    }
  }

  let action: SubagentControlAction
  switch (item.tool) {
    case 'sendInput':
    case 'sendMessage':
    case 'followupTask':
      action = 'message'
      break
    case 'wait':
      action = 'wait'
      break
    case 'resumeAgent':
      action = 'resume'
      break
    case 'interruptAgent':
      action = 'interrupt'
      break
    case 'closeAgent':
      action = 'stop'
      break
    case 'listAgents':
      action = 'list'
      break
    default: {
      const _exhaustive: never = item.tool
      return _exhaustive
    }
  }

  return {
    kind: 'subagent_control',
    rawName: item.tool,
    action,
    title: collabToolDisplayTitle(item.tool, prompt),
    status,
    ...(receiverThreadIds.length > 0 && { targetIds: receiverThreadIds }),
    ...(prompt && { message: prompt }),
    ...(model && { model }),
    ...(states && { output: states })
  }
}

function formatSubAgentActivity(
  item: SubAgentActivityItem,
  outputItem: SubAgentActivityItem | undefined,
  options: ProjectCodexToolOptions
): CanonicalToolCall {
  const resolved = outputItem ?? item
  const agentThreadId = nonEmptyString(resolved.agentThreadId) ?? nonEmptyString(item.agentThreadId)
  const agentPath = nonEmptyString(resolved.agentPath) ?? nonEmptyString(item.agentPath)
  const pathTitle = agentPath ? agentPath.split('/').filter(Boolean).pop() || agentPath : undefined
  const extraTitle = isPlainRecord(options.output) ? nonEmptyString(options.output.title) : undefined
  const title = extraTitle ?? pathTitle ?? 'Subagent'
  const model = nonEmptyString(resolved.model) ?? nonEmptyString(item.model)
  const activityKind = resolved.kind
  const status: ToolCallStatus =
    options.failed || activityKind === 'interrupted'
      ? 'failed'
      : options.complete || activityKind === 'completed'
        ? 'completed'
        : 'in_progress'

  return {
    kind: 'subagent',
    rawName: 'subAgentActivity',
    title,
    status,
    description: title,
    ...(model && { model }),
    ...(agentThreadId && { sessionId: agentThreadId }),
    ...(options.complete && {
      output: {
        ...(agentThreadId && { agentThreadId }),
        ...(agentPath && { agentPath }),
        ...(model && { model }),
        status: activityKind
      }
    })
  }
}

export function projectCodexToolItem(
  item: CodexToolThreadItem,
  options: ProjectCodexToolOptions = {}
): CanonicalToolCall {
  const outputItem =
    isPlainRecord(options.output) && options.output.type === item.type
      ? (options.output as CodexToolThreadItem)
      : undefined

  switch (item.type) {
    case 'commandExecution':
      return formatCommandExecution(item, outputItem as CommandExecutionItem | undefined, options)
    case 'fileChange':
      return formatFileChange(item, outputItem as FileChangeItem | undefined, options)
    case 'mcpToolCall':
      return formatMcpToolCall(item, outputItem as McpToolCallItem | undefined, options)
    case 'dynamicToolCall':
      return formatDynamicToolCall(item, outputItem as DynamicToolCallItem | undefined, options)
    case 'webSearch':
      return formatWebSearch(item, outputItem as WebSearchThreadItem | undefined, options)
    case 'imageView':
      return formatImageView(item, options)
    case 'collabAgentToolCall':
      return formatCollabAgentToolCall(item, outputItem as CollabAgentItem | undefined, options)
    case 'subAgentActivity':
      return formatSubAgentActivity(item, outputItem as SubAgentActivityItem | undefined, options)
    case 'imageGeneration':
      return formatImageGeneration(item, outputItem as ImageGenerationThreadItem | undefined, options)
    default: {
      const _exhaustive: never = item
      return _exhaustive
    }
  }
}

function normalizePatchChangeKind(rawKind: unknown): PatchChangeKind {
  if (rawKind === 'add') return { type: 'add' }
  if (rawKind === 'delete') return { type: 'delete' }
  if (isPlainRecord(rawKind)) {
    if (rawKind.type === 'add') return { type: 'add' }
    if (rawKind.type === 'delete') return { type: 'delete' }
    if (rawKind.type === 'update') {
      return { type: 'update', move_path: nonEmptyString(rawKind.move_path) ?? null }
    }
  }
  return { type: 'update', move_path: null }
}

function toCodexToolThreadItem(
  itemId: string,
  name: string,
  input: Record<string, unknown>
): CodexToolThreadItem | undefined {
  switch (name) {
    case 'commandExecution': {
      const rawCommand =
        nonEmptyString(input.command) ??
        (Array.isArray(input.command)
          ? input.command.filter((part): part is string => typeof part === 'string').join(' ')
          : '')
      return {
        type: 'commandExecution',
        id: nonEmptyString(input.id) ?? itemId,
        pluginId: null,
        scriptPath: null,
        command: rawCommand,
        cwd: nonEmptyString(input.cwd) ?? '',
        processId: null,
        source: 'agent',
        status: (input.status as CommandExecutionItem['status']) ?? 'inProgress',
        commandActions: Array.isArray(input.commandActions)
          ? (input.commandActions.filter(isPlainRecord) as CommandAction[])
          : [],
        aggregatedOutput: typeof input.aggregatedOutput === 'string' ? input.aggregatedOutput : null,
        exitCode: typeof input.exitCode === 'number' ? input.exitCode : null,
        durationMs: typeof input.durationMs === 'number' ? input.durationMs : null
      }
    }
    case 'fileChange': {
      const changes: FileUpdateChange[] = Array.isArray(input.changes)
        ? input.changes.filter(isPlainRecord).map((change) => ({
            path: nonEmptyString(change.path) ?? '',
            kind: normalizePatchChangeKind(change.kind),
            diff: typeof change.diff === 'string' ? change.diff : ''
          }))
        : []
      return {
        type: 'fileChange',
        id: nonEmptyString(input.id) ?? itemId,
        changes,
        status: (input.status as FileChangeItem['status']) ?? 'inProgress'
      }
    }
    case 'mcpToolCall':
      return {
        type: 'mcpToolCall',
        id: nonEmptyString(input.id) ?? itemId,
        server: nonEmptyString(input.server) ?? 'mcp',
        environmentId: null,
        tool: nonEmptyString(input.tool) ?? 'tool',
        status: (input.status as McpToolCallItem['status']) ?? 'inProgress',
        arguments: (input.arguments ?? {}) as McpToolCallItem['arguments'],
        appContext: null,
        mcpAppUi: null,
        pluginId: null,
        readOnlyHint: null,
        result: (input.result as McpToolCallItem['result']) ?? null,
        error: (input.error as McpToolCallItem['error']) ?? null,
        durationMs: typeof input.durationMs === 'number' ? input.durationMs : null
      }
    case 'dynamicToolCall':
      return {
        type: 'dynamicToolCall',
        id: nonEmptyString(input.id) ?? itemId,
        namespace: nonEmptyString(input.namespace) ?? null,
        tool: nonEmptyString(input.tool) ?? 'tool',
        arguments: (input.arguments ?? {}) as DynamicToolCallItem['arguments'],
        status: (input.status as DynamicToolCallItem['status']) ?? 'inProgress',
        contentItems: Array.isArray(input.contentItems)
          ? (input.contentItems as DynamicToolCallItem['contentItems'])
          : null,
        success: typeof input.success === 'boolean' ? input.success : null,
        durationMs: typeof input.durationMs === 'number' ? input.durationMs : null
      }
    case 'webSearch':
      return {
        type: 'webSearch',
        id: nonEmptyString(input.id) ?? itemId,
        query: nonEmptyString(input.query) ?? '',
        action: isPlainRecord(input.action) ? (input.action as WebSearchThreadItem['action']) : null,
        results: Array.isArray(input.results) ? (input.results as WebSearchThreadItem['results']) : null
      }
    case 'imageView':
      return {
        type: 'imageView',
        id: nonEmptyString(input.id) ?? itemId,
        path: nonEmptyString(input.path) ?? ''
      }
    case 'collabAgentToolCall':
      return {
        type: 'collabAgentToolCall',
        id: nonEmptyString(input.id) ?? itemId,
        tool: (nonEmptyString(input.tool) as CollabAgentTool | undefined) ?? 'spawnAgent',
        status: (input.status as CollabAgentItem['status']) ?? 'inProgress',
        senderThreadId: nonEmptyString(input.senderThreadId) ?? '',
        receiverThreadIds: Array.isArray(input.receiverThreadIds)
          ? input.receiverThreadIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [],
        prompt: nonEmptyString(input.prompt) ?? null,
        model: nonEmptyString(input.model) ?? null,
        reasoningEffort: null,
        agentsStates: isPlainRecord(input.agentsStates) ? (input.agentsStates as CollabAgentItem['agentsStates']) : {}
      }
    case 'subAgentActivity':
      return {
        type: 'subAgentActivity',
        id: nonEmptyString(input.id) ?? itemId,
        kind: (input.kind as SubAgentActivityItem['kind']) ?? 'started',
        agentThreadId: nonEmptyString(input.agentThreadId) ?? '',
        agentPath: nonEmptyString(input.agentPath) ?? '',
        model: nonEmptyString(input.model) ?? null,
        reasoningEffort: null
      }
    case 'imageGeneration':
      return {
        ...(input as Omit<ImageGenerationThreadItem, 'type' | 'id'>),
        type: 'imageGeneration',
        id: nonEmptyString(input.id) ?? itemId,
        status: nonEmptyString(input.status) ?? 'inProgress',
        revisedPrompt: nonEmptyString(input.revisedPrompt) ?? null,
        failure: isPlainRecord(input.failure) ? (input.failure as ImageGenerationThreadItem['failure']) : null,
        generationId: nonEmptyString(input.generationId) ?? null
      } as ImageGenerationThreadItem
    default:
      return undefined
  }
}

export function projectCodexToolCall(
  itemId: string,
  name: string,
  input: unknown,
  options: ProjectCodexToolOptions = {}
): CanonicalToolCall | undefined {
  if (name.startsWith('mcp__')) return undefined
  if (!isPlainRecord(input)) return undefined
  const normalizedItem = toCodexToolThreadItem(itemId, name, input)
  if (!normalizedItem) return undefined
  const normalizedOutput =
    isPlainRecord(options.output) && name === 'fileChange' && Array.isArray(options.output.changes)
      ? toCodexToolThreadItem(itemId, name, options.output)
      : options.output
  return projectCodexToolItem(
    normalizedItem,
    normalizedOutput !== undefined ? { ...options, output: normalizedOutput } : options
  )
}

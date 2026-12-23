import type { ExternalToolPresentation } from '@shared/ai/externalTool'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function truncateText(text: string | undefined, max = 96): string | undefined {
  if (!text) return undefined
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed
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

function mapCodexStatus(status: unknown, complete?: boolean, failed?: boolean): ExternalToolPresentation['status'] {
  if (failed || status === 'failed' || status === 'declined') return 'failed'
  if (complete || status === 'completed') return 'completed'
  return 'in_progress'
}

function codexFileChangeKind(rawKind: unknown): 'add' | 'delete' | 'update' {
  if (typeof rawKind === 'string') {
    if (rawKind === 'add' || rawKind === 'delete') return rawKind
    return 'update'
  }
  if (isPlainRecord(rawKind)) {
    if (rawKind.type === 'add' || rawKind.type === 'delete') return rawKind.type
  }
  return 'update'
}

function formatCommandExecution(
  item: Record<string, unknown>,
  options: { output?: unknown; failed?: boolean; complete?: boolean; liveOutput?: string }
): ExternalToolPresentation {
  const command =
    nonEmptyString(item.command) ??
    (Array.isArray(item.command)
      ? nonEmptyString(item.command.filter((part): part is string => typeof part === 'string').join(' '))
      : undefined) ??
    ''
  const cwd = nonEmptyString(item.cwd)
  const actions = Array.isArray(item.commandActions) ? item.commandActions.filter(isPlainRecord) : []

  let kind: ExternalToolPresentation['kind'] = 'execute'
  let title = truncateText(stripShellWrapper(command)) ?? 'Run command'
  const locations: NonNullable<ExternalToolPresentation['locations']> = []

  if (actions.length > 0 && actions.every((action) => action.type === 'read')) {
    kind = 'read'
    for (const action of actions) {
      const targetPath = nonEmptyString(action.path)
      if (targetPath && !locations.some((loc) => loc.path === targetPath)) locations.push({ path: targetPath })
    }
    if (locations.length === 1) title = locations[0].path
    else if (locations.length > 1) title = `Read ${locations.length} files`
  } else if (actions.length > 0 && actions.every((action) => action.type === 'listFiles' || action.type === 'search')) {
    kind = 'search'
    const queries: string[] = []
    for (const action of actions) {
      const targetPath = nonEmptyString(action.path)
      if (targetPath && !locations.some((loc) => loc.path === targetPath)) locations.push({ path: targetPath })
      const query = nonEmptyString(action.query)
      if (query) queries.push(query)
    }
    if (queries.length > 0) title = truncateText(queries.join(', ')) ?? title
    else if (locations.length === 1) title = locations[0].path
  }

  const outRecord = isPlainRecord(options.output) ? options.output : item
  const textOutput = nonEmptyString(outRecord.aggregatedOutput) ?? nonEmptyString(options.liveOutput)
  const exitCode = typeof outRecord.exitCode === 'number' ? outRecord.exitCode : undefined
  const durationMs = typeof outRecord.durationMs === 'number' ? outRecord.durationMs : undefined
  const status = mapCodexStatus(outRecord.status ?? item.status, options.complete, options.failed)
  const rawOutput =
    exitCode !== undefined || durationMs !== undefined
      ? { ...(exitCode !== undefined && { exitCode }), ...(durationMs !== undefined && { durationMs }) }
      : textOutput

  return {
    title,
    name: 'commandExecution',
    kind,
    status,
    ...(locations.length > 0 && { locations }),
    rawInput: { ...(command && { command }), ...(cwd && { cwd }) },
    ...(textOutput && { content: [{ type: 'content', content: { type: 'text', text: textOutput } }] }),
    ...(rawOutput !== undefined && { rawOutput }),
    ...(textOutput && rawOutput === textOutput && status === 'completed' ? { resultField: 'content' as const } : {})
  }
}

function codexFileChangeDiffContent(
  diff: string,
  kind: 'add' | 'delete' | 'update'
): { oldText?: string; newText: string } {
  if (/^@@ /m.test(diff)) {
    const lines = diff.split(/\r?\n/)
    const start = lines.findIndex((line) => line.startsWith('@@ '))
    const oldLines: string[] = []
    const newLines: string[] = []
    for (let i = start; i < lines.length; i++) {
      const line = lines[i]
      if (line.startsWith('@@ ') || line === '\\ No newline at end of file') {
        continue
      }
      if (line.startsWith('-')) {
        oldLines.push(line.slice(1))
      } else if (line.startsWith('+')) {
        newLines.push(line.slice(1))
      } else if (line.startsWith(' ')) {
        const text = line.slice(1)
        oldLines.push(text)
        newLines.push(text)
      } else {
        oldLines.push(line)
        newLines.push(line)
      }
    }
    return {
      ...(oldLines.length > 0 && { oldText: oldLines.join('\n') }),
      newText: kind === 'delete' ? '' : newLines.join('\n')
    }
  }
  if (kind === 'delete') return { oldText: diff, newText: '' }
  return { newText: diff }
}

function formatFileChange(
  item: Record<string, unknown>,
  options: { output?: unknown; failed?: boolean; complete?: boolean }
): ExternalToolPresentation {
  const outRecord = isPlainRecord(options.output) ? options.output : item
  const rawChanges = Array.isArray(outRecord.changes)
    ? outRecord.changes
    : Array.isArray(item.changes)
      ? item.changes
      : []
  const changes = rawChanges.filter(isPlainRecord)
  const locations: NonNullable<ExternalToolPresentation['locations']> = []
  const diffPaths: string[] = []
  const content: NonNullable<ExternalToolPresentation['content']> = []
  const kinds = new Set<'add' | 'delete' | 'update'>()

  for (const change of changes) {
    const filePath = nonEmptyString(change.path)
    if (!filePath) continue
    const changeKind = codexFileChangeKind(change.kind)
    kinds.add(changeKind)
    if (!locations.some((loc) => loc.path === filePath)) locations.push({ path: filePath })
    if (changeKind !== 'delete' && !diffPaths.includes(filePath)) diffPaths.push(filePath)
    if (typeof change.diff === 'string' && change.diff.length > 0) {
      content.push({ type: 'diff', path: filePath, ...codexFileChangeDiffContent(change.diff, changeKind) })
    }
  }

  const kind: ExternalToolPresentation['kind'] = kinds.size === 1 && kinds.has('delete') ? 'delete' : 'edit'
  const title =
    locations.length === 1 ? locations[0].path : locations.length > 1 ? `Edit ${locations.length} files` : 'Edit files'
  const status = mapCodexStatus(outRecord.status ?? item.status, options.complete, options.failed)
  const fileSummary = locations.map((loc) => loc.path)

  return {
    title,
    name: 'fileChange',
    kind,
    status,
    ...(locations.length > 0 && { locations }),
    ...(diffPaths.length > 0 && { diffPaths }),
    ...(content.length > 0 && { content }),
    rawInput: fileSummary.length > 0 ? { files: fileSummary } : {},
    ...(options.complete && { rawOutput: { status: outRecord.status ?? item.status ?? status, files: fileSummary } })
  }
}

function formatMcpToolCall(
  item: Record<string, unknown>,
  options: { output?: unknown; failed?: boolean; complete?: boolean }
): ExternalToolPresentation {
  const outRecord = isPlainRecord(options.output) ? options.output : item
  const server = nonEmptyString(item.server) ?? 'mcp'
  const tool = nonEmptyString(item.tool) ?? 'tool'
  const status = mapCodexStatus(outRecord.status ?? item.status, options.complete, options.failed)
  const rawOutput =
    status === 'failed'
      ? (outRecord.error ?? outRecord.result)
      : (outRecord.result ?? (options.complete ? options.output : undefined))

  return {
    title: `${server} · ${tool}`,
    name: `${server}:${tool}`,
    kind: 'other',
    status,
    rawInput: item.arguments ?? {},
    ...(rawOutput !== undefined && { rawOutput })
  }
}

function formatDynamicToolCall(
  item: Record<string, unknown>,
  options: { output?: unknown; failed?: boolean; complete?: boolean }
): ExternalToolPresentation {
  const outRecord = isPlainRecord(options.output) ? options.output : item
  const namespace = nonEmptyString(item.namespace)
  const tool = nonEmptyString(item.tool) ?? 'tool'
  const fullName = namespace ? `${namespace}:${tool}` : tool
  const title = namespace ? `${namespace} · ${tool}` : tool
  const failed = options.failed || outRecord.success === false || item.success === false
  const status = mapCodexStatus(outRecord.status ?? item.status, options.complete, failed)
  const contentItems = outRecord.contentItems ?? item.contentItems

  return {
    title,
    name: fullName,
    kind: 'other',
    status,
    rawInput: item.arguments ?? {},
    ...(contentItems != null && { rawOutput: contentItems })
  }
}

function formatWebSearch(
  item: Record<string, unknown>,
  options: { output?: unknown; failed?: boolean; complete?: boolean }
): ExternalToolPresentation {
  const outRecord = isPlainRecord(options.output) ? options.output : item
  const query = nonEmptyString(item.query)
  const action = isPlainRecord(item.action) ? item.action : undefined
  const url = action ? nonEmptyString(action.url) : undefined
  const title = truncateText(query ?? url) ?? 'Web Search'
  const status = mapCodexStatus(outRecord.status ?? item.status, options.complete, options.failed)
  const results = outRecord.results ?? item.results

  return {
    title,
    name: 'webSearch',
    kind: 'fetch',
    status,
    rawInput: { ...(query && { query }), ...(action && { action }) },
    ...(results != null && { rawOutput: results })
  }
}

function formatImageView(
  item: Record<string, unknown>,
  options: { failed?: boolean; complete?: boolean }
): ExternalToolPresentation {
  const targetPath = nonEmptyString(item.path)
  return {
    title: targetPath ?? 'View image',
    name: 'imageView',
    kind: 'read',
    status: mapCodexStatus(item.status, options.complete, options.failed),
    ...(targetPath && { locations: [{ path: targetPath }] }),
    rawInput: targetPath ? { path: targetPath } : {}
  }
}

function collabToolDisplayTitle(tool: string, prompt: string | undefined): string {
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
    default:
      return tool
  }
}

function formatCollabAgentToolCall(
  item: Record<string, unknown>,
  options: { output?: unknown; failed?: boolean; complete?: boolean }
): ExternalToolPresentation {
  const outRecord = isPlainRecord(options.output) ? options.output : item
  const tool = nonEmptyString(item.tool) ?? 'collabAgentToolCall'
  const prompt = nonEmptyString(item.prompt)
  const model = nonEmptyString(item.model)
  const reasoningEffort = nonEmptyString(item.reasoningEffort)
  const rawReceivers = Array.isArray(outRecord.receiverThreadIds)
    ? outRecord.receiverThreadIds
    : Array.isArray(item.receiverThreadIds)
      ? item.receiverThreadIds
      : []
  const receiverThreadIds = rawReceivers.filter((id): id is string => typeof id === 'string' && id.length > 0)
  const states = isPlainRecord(outRecord.agentsStates)
    ? outRecord.agentsStates
    : isPlainRecord(item.agentsStates)
      ? item.agentsStates
      : undefined
  const status = mapCodexStatus(outRecord.status ?? item.status, options.complete, options.failed)

  return {
    title: collabToolDisplayTitle(tool, prompt),
    name: tool,
    kind: 'other',
    status,
    ...(receiverThreadIds.length > 0 && {
      content: receiverThreadIds.map((sessionId) => ({ type: 'session', sessionId }))
    }),
    rawInput: {
      tool,
      ...(prompt && { prompt }),
      ...(model && { model }),
      ...(reasoningEffort && { reasoningEffort }),
      ...(receiverThreadIds.length > 0 && { receiverThreadIds })
    },
    ...(states && Object.keys(states).length > 0 && { rawOutput: states })
  }
}

function formatSubAgentActivity(
  item: Record<string, unknown>,
  options: { output?: unknown; failed?: boolean; complete?: boolean }
): ExternalToolPresentation {
  const outRecord = isPlainRecord(options.output) ? options.output : item
  const agentThreadId = nonEmptyString(outRecord.agentThreadId) ?? nonEmptyString(item.agentThreadId)
  const agentPath = nonEmptyString(outRecord.agentPath) ?? nonEmptyString(item.agentPath)
  const pathTitle = agentPath ? agentPath.split('/').filter(Boolean).pop() || agentPath : undefined
  const title = nonEmptyString(outRecord.title) ?? nonEmptyString(item.title) ?? pathTitle ?? 'Subagent'
  const model = nonEmptyString(outRecord.model) ?? nonEmptyString(item.model)
  const activityKind = nonEmptyString(outRecord.kind) ?? nonEmptyString(item.kind)
  const status: ExternalToolPresentation['status'] =
    options.failed || activityKind === 'interrupted'
      ? 'failed'
      : options.complete || activityKind === 'completed'
        ? 'completed'
        : 'in_progress'

  return {
    title,
    name: 'subAgentActivity',
    kind: 'other',
    status,
    ...(agentThreadId && { content: [{ type: 'session', sessionId: agentThreadId }] }),
    rawInput: {
      ...(agentThreadId && { agentThreadId }),
      ...(agentPath && { agentPath }),
      ...(model && { model }),
      ...(activityKind && { kind: activityKind })
    },
    ...(options.complete && {
      rawOutput: {
        ...(agentThreadId && { agentThreadId }),
        ...(agentPath && { agentPath }),
        ...(model && { model }),
        status: nonEmptyString(outRecord.status) ?? activityKind ?? status
      }
    })
  }
}

export function buildCodexExternalTool(
  name: string,
  input: unknown,
  options: { output?: unknown; failed?: boolean; complete?: boolean; liveOutput?: string } = {}
): ExternalToolPresentation | undefined {
  if (name.startsWith('mcp__')) return undefined
  if (!isPlainRecord(input)) return undefined
  switch (name) {
    case 'commandExecution':
      return formatCommandExecution(input, options)
    case 'fileChange':
      return formatFileChange(input, options)
    case 'mcpToolCall':
      return formatMcpToolCall(input, options)
    case 'dynamicToolCall':
      return formatDynamicToolCall(input, options)
    case 'webSearch':
      return formatWebSearch(input, options)
    case 'imageView':
      return formatImageView(input, options)
    case 'collabAgentToolCall':
      return formatCollabAgentToolCall(input, options)
    case 'subAgentActivity':
      return formatSubAgentActivity(input, options)
    default:
      return undefined
  }
}

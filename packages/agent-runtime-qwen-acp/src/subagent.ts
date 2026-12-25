import type {
  AcpContentBlock,
  AcpSessionNotification,
  AcpSessionUpdate,
  AcpSubagentUpdate
} from '@cherrystudio/agent-runtime-acp/v1'

export interface QwenSubagentMeta {
  readonly agentId?: string
  readonly agentType?: string
  readonly subagentName?: string
  readonly description?: string
  readonly parentSessionId?: string
  readonly toolUseId?: string
  readonly parentAgentId?: string | null
  readonly status?: string
  readonly model?: string
}

export type QwenSubagentWatcherEvent =
  | { readonly kind: 'meta'; readonly agentId: string; readonly meta: QwenSubagentMeta }
  | { readonly kind: 'lines'; readonly agentId: string; readonly lines: readonly string[] }

export type QwenSubagentWatcher = (
  input: { readonly sessionId: string; readonly cwd: string },
  onEvent: (event: QwenSubagentWatcherEvent) => void
) => () => void

type ToolCallUpdateShape = Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' }>
type ToolKind = NonNullable<ToolCallUpdateShape['kind']>
type ToolLocation = NonNullable<ToolCallUpdateShape['locations']>[number]
type SubagentState = NonNullable<AcpSubagentUpdate['state']>

interface ParentToolEntry {
  toolCallId: string
  rawTitle?: string
  upgradedTitle?: string
  linkedChildId?: string
}

interface ChildSubagentState {
  agentId: string
  parentSessionId: string
  parentToolCallId?: string
  title?: string
  description?: string
  stateKey?: string
  toolSeq: number
  msgSeq: number
  thoughtSeq: number
  completed: boolean
  handoffSent: boolean
  linkedParent: boolean
  lastReportedMessage?: string
  pendingTools: Array<{ toolCallId: string; name?: string }>
  bufferedLines: string[]
}

const GENERIC_PARENT_TITLES = new Set(['toolcall', 'tool_call', 'agent', 'task'])

export function isSafeQwenSessionId(sessionId: string): boolean {
  const trimmed = sessionId.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  if (/[/\\]/.test(trimmed)) return false
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 32) return false
  }
  return true
}

export function sanitizeQwenCwd(cwd: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === 'win32' ? cwd.toLowerCase() : cwd
  return normalized.replace(/[^a-zA-Z0-9]/g, '-')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function truncateText(text: string | undefined, max = 160): string | undefined {
  if (!text) return undefined
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  if (collapsed.length <= max) return collapsed
  let end = max - 1
  const high = collapsed.charCodeAt(end - 1)
  const low = collapsed.charCodeAt(end)
  // Keep an astral character whole instead of emitting half a surrogate pair.
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) end -= 1
  return `${collapsed.slice(0, end)}…`
}

function isGenericParentTitle(title: string | null | undefined): boolean {
  const normalized = nonEmptyString(title)?.toLowerCase()
  return !normalized || GENERIC_PARENT_TITLES.has(normalized)
}

function extractDelegatedToolFields(rawInput: unknown): {
  toolName?: string
  description?: string
  subagentType?: string
  prompt?: string
} {
  if (!isPlainRecord(rawInput)) return {}
  const nestedArgs = isPlainRecord(rawInput.arguments)
    ? rawInput.arguments
    : isPlainRecord(rawInput.args)
      ? rawInput.args
      : undefined
  const source = nestedArgs ?? rawInput
  return {
    toolName: nonEmptyString(rawInput.name) ?? nonEmptyString(rawInput.toolName),
    description: nonEmptyString(source.description) ?? nonEmptyString(source.title),
    subagentType: nonEmptyString(source.subagent_type) ?? nonEmptyString(source.subagentType),
    prompt: nonEmptyString(source.prompt) ?? nonEmptyString(source.task)
  }
}

function isQwenSubagentParentUpdate(
  update: Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
): boolean {
  if (update.name === 'agent' || update.name === 'task' || update.name === 'tool_call') return true
  if (isPlainRecord(update._meta)) {
    if (update._meta.toolName === 'agent' || update._meta.subagentSessionReady === true) return true
  }
  const fields = extractDelegatedToolFields(update.rawInput)
  if (fields.toolName === 'agent' || fields.toolName === 'task' || fields.subagentType) return true
  return typeof update.title === 'string' && /^(?:ToolCall|Agent|Task)\b/i.test(update.title.trim())
}

function mapQwenSubagentState(status: string | undefined): SubagentState {
  switch (status?.trim().toLowerCase()) {
    case 'completed':
    case 'done':
    case 'succeeded':
    case 'success':
      return { state: 'idle', stopReason: 'end_turn' }
    case 'failed':
    case 'error':
      return { state: 'idle', stopReason: 'refusal' }
    case 'cancelled':
    case 'canceled':
    case 'stopped':
    case 'interrupted':
      return { state: 'idle', stopReason: 'cancelled' }
    default:
      return { state: 'running' }
  }
}

function isTerminalQwenStatus(status: string | undefined): boolean {
  const normalized = status?.trim().toLowerCase()
  return (
    normalized === 'completed' ||
    normalized === 'done' ||
    normalized === 'succeeded' ||
    normalized === 'success' ||
    normalized === 'failed' ||
    normalized === 'error' ||
    normalized === 'cancelled' ||
    normalized === 'canceled' ||
    normalized === 'stopped' ||
    normalized === 'interrupted'
  )
}

function mapQwenToolKind(name: string): ToolKind {
  switch (name) {
    case 'read_file':
    case 'read_many_files':
      return 'read'
    case 'write_file':
    case 'edit':
    case 'replace':
      return 'edit'
    case 'run_shell_command':
    case 'bash':
      return 'execute'
    case 'web_fetch':
    case 'web_search':
      return 'fetch'
    case 'grep_search':
    case 'grep':
    case 'glob':
    case 'list_directory':
      return 'search'
    default:
      return 'other'
  }
}

function extractQwenToolLocations(args: Record<string, unknown>): ToolLocation[] {
  const targetPath =
    nonEmptyString(args.file_path) ??
    nonEmptyString(args.path) ??
    nonEmptyString(args.absolute_path) ??
    nonEmptyString(args.directory) ??
    nonEmptyString(args.dir_path)
  if (!targetPath) return []
  const rawLine = args.offset ?? args.start_line ?? args.line
  const line = typeof rawLine === 'number' && Number.isFinite(rawLine) ? rawLine : undefined
  return [{ path: targetPath, ...(line !== undefined && { line }) }]
}

function formatQwenToolTitle(name: string, args: Record<string, unknown>): string {
  const description = nonEmptyString(args.description)
  const targetPath =
    nonEmptyString(args.file_path) ??
    nonEmptyString(args.path) ??
    nonEmptyString(args.absolute_path) ??
    nonEmptyString(args.directory)
  const command = nonEmptyString(args.command)
  const pattern = nonEmptyString(args.pattern) ?? nonEmptyString(args.query)
  switch (name) {
    case 'read_file':
      return targetPath ? `Read ${targetPath}` : 'Read file'
    case 'write_file':
      return targetPath ? `Write ${targetPath}` : 'Write file'
    case 'edit':
    case 'replace':
      return targetPath ? `Edit ${targetPath}` : 'Edit file'
    case 'run_shell_command':
    case 'bash':
      return description ?? truncateText(command, 96) ?? 'Run command'
    case 'grep_search':
    case 'grep':
      return pattern ? `Search ${pattern}` : 'Search'
    case 'glob':
      return pattern ? `Find ${pattern}` : 'Find files'
    case 'list_directory':
      return targetPath ? `List ${targetPath}` : 'List directory'
    case 'agent': {
      const subagentType = nonEmptyString(args.subagent_type)
      if (subagentType && description) return `${subagentType}: ${description}`
      return description ?? subagentType ?? 'Agent'
    }
    default:
      return description ?? targetPath ?? pattern ?? truncateText(command, 96) ?? name
  }
}

function extractPartsText(parts: unknown[]): {
  text: string
  thoughts: string[]
  functionCalls: Array<{ id?: string; name: string; args: Record<string, unknown> }>
  functionResponses: Array<{ id?: string; name?: string; output?: unknown; error?: string }>
} {
  const textChunks: string[] = []
  const thoughts: string[] = []
  const functionCalls: Array<{ id?: string; name: string; args: Record<string, unknown> }> = []
  const functionResponses: Array<{ id?: string; name?: string; output?: unknown; error?: string }> = []

  for (const part of parts) {
    if (!isPlainRecord(part)) continue
    if (typeof part.text === 'string' && part.text.trim()) {
      if (part.thought === true) thoughts.push(part.text)
      else textChunks.push(part.text)
    }
    if (isPlainRecord(part.functionCall)) {
      const name = nonEmptyString(part.functionCall.name)
      if (name) {
        functionCalls.push({
          id: nonEmptyString(part.functionCall.id),
          name,
          args: isPlainRecord(part.functionCall.args) ? part.functionCall.args : {}
        })
      }
    }
    if (isPlainRecord(part.functionResponse)) {
      const response = isPlainRecord(part.functionResponse.response)
        ? part.functionResponse.response
        : part.functionResponse.response
      const errorText = isPlainRecord(response) ? nonEmptyString(response.error) : undefined
      const output = isPlainRecord(response) && 'output' in response ? response.output : response
      functionResponses.push({
        id: nonEmptyString(part.functionResponse.id),
        name: nonEmptyString(part.functionResponse.name),
        output,
        error: errorText
      })
    }
  }

  return {
    text: textChunks.join('\n'),
    thoughts,
    functionCalls,
    functionResponses
  }
}

function formatUpgradedParentTitle(
  meta: Pick<QwenSubagentMeta, 'agentType' | 'subagentName' | 'description'>
): string | undefined {
  const typeLabel = nonEmptyString(meta.agentType) ?? nonEmptyString(meta.subagentName)
  const desc = nonEmptyString(meta.description)
  if (typeLabel && desc) return `${typeLabel}: ${desc}`
  return desc ?? typeLabel
}

/**
 * Bridges Qwen Code CLI per-subagent `.meta.json` + `.jsonl` transcripts into standard ACP v1.35
 * subagent updates while backing off immediately if Qwen begins emitting native `subagent_update`.
 */
export class QwenSubagentBridge {
  private sawNativeSubagentUpdate = false
  private closed = false
  private syntheticDepth = 0
  private messageSeq = 0
  private stopWatching?: () => void
  private readonly parentTools = new Map<string, ParentToolEntry>()
  private readonly children = new Map<string, ChildSubagentState>()

  constructor(
    private readonly rootSessionId: string,
    private readonly cwd: string,
    private readonly emitUpdate: ((notification: AcpSessionNotification) => void) | undefined,
    private readonly watchSubagents: QwenSubagentWatcher | undefined
  ) {}

  observeUpdate(update: AcpSessionUpdate, sessionId?: string): void {
    if (sessionId && sessionId !== this.rootSessionId) return
    if (this.closed || this.syntheticDepth > 0 || this.sawNativeSubagentUpdate) return
    if (update.sessionUpdate === 'subagent_update') {
      this.disableForNative()
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (!this.watchSubagents || !this.emitUpdate || !this.cwd.trim() || !isSafeQwenSessionId(this.rootSessionId)) return

    const existing = this.parentTools.get(update.toolCallId)
    if (!existing && !isQwenSubagentParentUpdate(update)) return

    const entry: ParentToolEntry = existing ?? { toolCallId: update.toolCallId }
    if (typeof update.title === 'string') entry.rawTitle = update.title
    const fields = extractDelegatedToolFields(update.rawInput)
    entry.upgradedTitle ??= formatUpgradedParentTitle({
      agentType: fields.subagentType,
      description: fields.description
    })
    this.parentTools.set(update.toolCallId, entry)

    if (entry.upgradedTitle && isGenericParentTitle(update.title)) {
      const upgradedTitle = entry.upgradedTitle
      const toolCallId = entry.toolCallId
      queueMicrotask(() => {
        if (this.closed || this.sawNativeSubagentUpdate) return
        this.emit(this.rootSessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          title: upgradedTitle
        })
      })
    }

    if (entry.linkedChildId && (update.status === 'completed' || update.status === 'failed')) {
      const child = this.children.get(entry.linkedChildId)
      if (child && !child.completed) {
        this.completeChild(child, update.status === 'failed' ? 'failed' : 'completed')
      }
    }

    this.ensureWatcher()
  }

  close(): void {
    this.closed = true
    this.stopWatching?.()
    this.stopWatching = undefined
    this.children.clear()
    this.parentTools.clear()
  }

  private disableForNative(): void {
    this.sawNativeSubagentUpdate = true
    this.close()
  }

  private emit(sessionId: string, update: AcpSessionUpdate): void {
    if (this.closed || !this.emitUpdate || this.sawNativeSubagentUpdate) return
    this.syntheticDepth += 1
    try {
      this.emitUpdate({ sessionId, update })
    } finally {
      this.syntheticDepth -= 1
    }
  }

  private emitSessionTextMessage(senderSessionId: string, recipientSessionId: string, text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    const content: AcpContentBlock[] = [{ type: 'text', text: trimmed }]
    this.emit(this.rootSessionId, {
      sessionUpdate: 'session_message',
      messageId: `${this.rootSessionId}:msg:${++this.messageSeq}`,
      senderSessionId,
      recipientSessionId,
      content
    })
  }

  private ensureWatcher(): void {
    if (this.closed || this.stopWatching || !this.watchSubagents || this.sawNativeSubagentUpdate) return
    this.stopWatching = this.watchSubagents({ sessionId: this.rootSessionId, cwd: this.cwd }, (event) => {
      if (this.closed || this.sawNativeSubagentUpdate) return
      if (event.kind === 'meta') this.handleMeta(event.agentId, event.meta)
      else this.handleLines(event.agentId, event.lines)
    })
  }

  private getOrCreateChild(agentId: string): ChildSubagentState {
    let child = this.children.get(agentId)
    if (!child) {
      child = {
        agentId,
        parentSessionId: this.rootSessionId,
        toolSeq: 0,
        msgSeq: 0,
        thoughtSeq: 0,
        completed: false,
        handoffSent: false,
        linkedParent: false,
        pendingTools: [],
        bufferedLines: []
      }
      this.children.set(agentId, child)
    }
    return child
  }

  private handleMeta(rawAgentId: string, meta: QwenSubagentMeta): void {
    const agentId = nonEmptyString(meta.agentId) ?? rawAgentId
    const child = this.getOrCreateChild(agentId)
    const parentAgentId = nonEmptyString(meta.parentAgentId ?? undefined)
    if (parentAgentId && parentAgentId !== agentId && this.children.has(parentAgentId)) {
      child.parentSessionId = parentAgentId
    }
    const toolUseId = nonEmptyString(meta.toolUseId)
    if (toolUseId) child.parentToolCallId ??= toolUseId

    const title =
      nonEmptyString(meta.description) ??
      nonEmptyString(meta.agentType) ??
      nonEmptyString(meta.subagentName) ??
      child.title ??
      agentId
    const state = mapQwenSubagentState(meta.status)
    const stopReason = 'stopReason' in state && typeof state.stopReason === 'string' ? state.stopReason : ''
    const nextStateKey = `${title}\0${state.state}\0${stopReason}`

    child.title = title

    if (child.stateKey !== nextStateKey) {
      child.stateKey = nextStateKey
      this.emit(child.parentSessionId, {
        sessionUpdate: 'subagent_update',
        sessionId: agentId,
        title,
        state
      })
    }

    if (child.parentToolCallId && !child.linkedParent) {
      child.linkedParent = true
      const parentEntry = this.parentTools.get(child.parentToolCallId)
      const upgradedTitle = formatUpgradedParentTitle(meta)
      if (parentEntry) {
        parentEntry.linkedChildId = agentId
        if (upgradedTitle) parentEntry.upgradedTitle = upgradedTitle
      }
      const shouldSetTitle = upgradedTitle && (!parentEntry || isGenericParentTitle(parentEntry.rawTitle))
      this.emit(child.parentSessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: child.parentToolCallId,
        ...(shouldSetTitle && { title: upgradedTitle }),
        content: [{ type: 'session', sessionId: agentId }]
      })
    }

    if (child.bufferedLines.length > 0 && child.linkedParent) {
      const queued = child.bufferedLines.splice(0)
      this.processChildLines(child, queued)
    }

    if (isTerminalQwenStatus(meta.status) && !child.completed) {
      this.completeChild(child, meta.status)
    }
  }

  private handleLines(agentId: string, lines: readonly string[]): void {
    const child = this.getOrCreateChild(agentId)
    if (!child.linkedParent) {
      child.bufferedLines.push(...lines)
      return
    }
    this.processChildLines(child, lines)
  }

  private processChildLines(child: ChildSubagentState, lines: readonly string[]): void {
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (!isPlainRecord(parsed)) continue
      const recordType = nonEmptyString(parsed.type)
      if (!recordType || recordType === 'system') continue

      const message = isPlainRecord(parsed.message) ? parsed.message : undefined
      const rawParts = message && Array.isArray(message.parts) ? message.parts : []
      const { text, thoughts, functionCalls, functionResponses } = extractPartsText(rawParts)

      if (recordType === 'user') {
        if (text.trim() && !child.handoffSent) {
          child.handoffSent = true
          this.emitSessionTextMessage(child.parentSessionId, child.agentId, text)
        }
        continue
      }

      if (recordType === 'assistant') {
        for (const thought of thoughts) {
          if (!thought.trim()) continue
          this.emit(child.agentId, {
            sessionUpdate: 'agent_thought_chunk',
            messageId: `${child.agentId}:thought:${++child.thoughtSeq}`,
            content: { type: 'text', text: thought }
          })
        }

        for (const call of functionCalls) {
          const toolCallId = call.id ?? `${child.agentId}:tc:${++child.toolSeq}`
          child.pendingTools.push({ toolCallId, name: call.name })
          const locations = extractQwenToolLocations(call.args)
          this.emit(child.agentId, {
            sessionUpdate: 'tool_call',
            toolCallId,
            title: formatQwenToolTitle(call.name, call.args),
            name: call.name,
            kind: mapQwenToolKind(call.name),
            status: 'in_progress',
            rawInput: call.args,
            ...(locations.length > 0 && { locations })
          })
        }

        if (text.trim()) {
          child.lastReportedMessage = text
          this.emit(child.agentId, {
            sessionUpdate: 'agent_message_chunk',
            messageId: `${child.agentId}:msg:${++child.msgSeq}`,
            content: { type: 'text', text }
          })
        }

        if (isPlainRecord(parsed.usageMetadata)) {
          const total =
            typeof parsed.usageMetadata.totalTokenCount === 'number' ? parsed.usageMetadata.totalTokenCount : undefined
          const promptTokens =
            typeof parsed.usageMetadata.promptTokenCount === 'number' ? parsed.usageMetadata.promptTokenCount : 0
          const candidateTokens =
            typeof parsed.usageMetadata.candidatesTokenCount === 'number'
              ? parsed.usageMetadata.candidatesTokenCount
              : 0
          const used = total && total > 0 ? total : promptTokens + candidateTokens
          if (used > 0) {
            this.emit(child.agentId, {
              sessionUpdate: 'usage_update',
              used,
              size: 0
            })
          }
        }
        continue
      }

      if (recordType === 'tool_result') {
        for (const resp of functionResponses) {
          const matchIndex = resp.id ? child.pendingTools.findIndex((item) => item.toolCallId === resp.id) : 0
          const matched = matchIndex >= 0 ? child.pendingTools.splice(matchIndex, 1)[0] : undefined
          const toolCallId = matched?.toolCallId ?? resp.id
          if (!toolCallId) continue
          const failed = Boolean(resp.error)
          this.emit(child.agentId, {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: failed ? 'failed' : 'completed',
            rawOutput: failed ? resp.error : resp.output
          })
        }
      }
    }
  }

  private completeChild(child: ChildSubagentState, status?: string): void {
    if (child.completed) return
    child.completed = true
    for (const pending of child.pendingTools.splice(0)) {
      this.emit(child.agentId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: pending.toolCallId,
        status: 'completed'
      })
    }
    const state = mapQwenSubagentState(status ?? 'completed')
    const normalizedState: SubagentState = state.state === 'running' ? { state: 'idle', stopReason: 'end_turn' } : state
    const stopReason =
      'stopReason' in normalizedState && typeof normalizedState.stopReason === 'string'
        ? normalizedState.stopReason
        : ''
    const nextStateKey = `${child.title ?? child.agentId}\0${normalizedState.state}\0${stopReason}`
    if (child.stateKey !== nextStateKey) {
      child.stateKey = nextStateKey
      this.emit(child.parentSessionId, {
        sessionUpdate: 'subagent_update',
        sessionId: child.agentId,
        state: normalizedState
      })
    }
  }
}

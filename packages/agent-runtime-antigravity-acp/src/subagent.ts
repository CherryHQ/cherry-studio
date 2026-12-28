import type { AcpContentBlock, AcpSessionNotification, AcpSessionUpdate } from '@cherrystudio/agent-runtime-acp/v1'

export const ANTIGRAVITY_UUID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

export type AntigravityTranscriptWatcher = (
  sessionId: string,
  onLines: (lines: readonly string[]) => void
) => () => void

type ToolCallUpdateShape = Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' }>
type ToolKind = NonNullable<ToolCallUpdateShape['kind']>
type ToolLocation = NonNullable<ToolCallUpdateShape['locations']>[number]

interface ParsedPlannerToolCall {
  name: string
  args: Record<string, unknown>
}

interface ParentInvokeEntry {
  toolCallId: string
  prompt?: string
  role?: string
  typeName?: string
  linkedChildId?: string
}

type PendingChildTool = { kind: 'tool'; toolCallId: string } | { kind: 'session-message' }

interface ChildSubagentState {
  sessionId: string
  parentToolCallId?: string
  title?: string
  prompt?: string
  toolSeq: number
  msgSeq: number
  thoughtSeq: number
  completed: boolean
  handoffSent: boolean
  lastReportedMessage?: string
  pendingTools: PendingChildTool[]
  stopWatching?: () => void
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function decodeAntigravityArgValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (!trimmed) return raw
  const first = trimmed[0]
  if (
    first !== '"' &&
    first !== '{' &&
    first !== '[' &&
    trimmed !== 'true' &&
    trimmed !== 'false' &&
    !/^-?\d/.test(trimmed)
  ) {
    return raw
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

function decodeArgsRecord(raw: unknown): Record<string, unknown> {
  if (!isPlainRecord(raw)) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    out[key] = decodeAntigravityArgValue(value)
  }
  return out
}

function readStringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) return trimmed
    }
  }
  return undefined
}

function truncateText(text: string | undefined, max = 160): string | undefined {
  if (!text) return undefined
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (!singleLine) return undefined
  if (singleLine.length <= max) return singleLine
  let end = max - 1
  const high = singleLine.charCodeAt(end - 1)
  const low = singleLine.charCodeAt(end)
  // Keep an astral character whole instead of emitting half a surrogate pair.
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) end -= 1
  return `${singleLine.slice(0, end)}…`
}

function extractCreatedSubagentId(content: string): string | undefined {
  const marker = 'Created the following subagent:'
  const index = content.indexOf(marker)
  if (index === -1) return undefined
  const jsonStart = content.indexOf('{', index + marker.length)
  if (jsonStart === -1) return undefined
  const jsonEnd = content.indexOf('}', jsonStart)
  if (jsonEnd === -1) return undefined
  try {
    const parsed: unknown = JSON.parse(content.slice(jsonStart, jsonEnd + 1))
    if (isPlainRecord(parsed) && typeof parsed.conversationId === 'string') {
      const id = parsed.conversationId.trim()
      return ANTIGRAVITY_UUID_PATTERN.test(id) ? id : undefined
    }
  } catch {
    // Ignore malformed payload while line is incomplete.
  }
  return undefined
}

function extractSystemMessageSenderAndBody(content: string): { sender?: string; body?: string } | undefined {
  const match = /\[Message\]\s+timestamp=[^\s]+\s+sender=([^\s]+)\s+priority=[^\s]+\s+content=([\s\S]*)/.exec(content)
  if (!match) return undefined
  const sender = match[1]?.trim()
  const body = match[2]?.replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim()
  return {
    ...(sender && ANTIGRAVITY_UUID_PATTERN.test(sender) ? { sender } : {}),
    ...(body ? { body } : {})
  }
}

function isInvokeSubagentUpdate(title: unknown, name: unknown): boolean {
  if (name === 'invoke_subagent') return true
  return typeof title === 'string' && /\binvoke_subagent\b/i.test(title)
}

function mapAntigravityToolKind(name: string): ToolKind {
  switch (name) {
    case 'read_file':
    case 'view_file':
      return 'read'
    case 'write_file':
    case 'write_to_file':
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return 'edit'
    case 'run_command':
    case 'command_status':
      return 'execute'
    case 'search_web':
    case 'read_url_content':
      return 'fetch'
    case 'grep_search':
    case 'find_by_name':
    case 'list_dir':
      return 'search'
    default:
      return 'other'
  }
}

function extractAntigravityToolLocations(args: Record<string, unknown>): ToolLocation[] {
  const pathValue = readStringArg(
    args,
    'Path',
    'path',
    'AbsolutePath',
    'TargetFile',
    'SearchDirectory',
    'DirectoryPath'
  )
  if (!pathValue) return []
  const rawLine = args.StartLine ?? args.startLine
  const line = typeof rawLine === 'number' && Number.isFinite(rawLine) ? rawLine : undefined
  return [{ path: pathValue, ...(line !== undefined && { line }) }]
}

function formatAntigravityToolTitle(name: string, args: Record<string, unknown>): string {
  const summary = readStringArg(args, 'toolSummary', 'Description')
  if (summary) return summary
  const targetPath = readStringArg(
    args,
    'Path',
    'path',
    'AbsolutePath',
    'TargetFile',
    'DirectoryPath',
    'SearchDirectory'
  )
  if (targetPath) return `${name} ${targetPath}`
  const command = readStringArg(args, 'CommandLine', 'command')
  if (command) return truncateText(command, 80) ?? name
  const query = readStringArg(args, 'query', 'Query', 'Pattern')
  if (query) return `${name}: ${truncateText(query, 60)}`
  return name
}

function parseTranscriptLine(line: string):
  | {
      type: 'PLANNER_RESPONSE'
      status?: string
      thinking?: string
      content?: string
      inputTokens?: number
      cacheReadTokens?: number
      outputTokens?: number
      toolCalls: ParsedPlannerToolCall[]
    }
  | { type: 'GENERIC'; content: string }
  | { type: 'SYSTEM_MESSAGE'; content: string }
  | undefined {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') return undefined
  if (parsed.type === 'PLANNER_RESPONSE') {
    const rawToolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : []
    const toolCalls: ParsedPlannerToolCall[] = []
    for (const item of rawToolCalls) {
      if (!isPlainRecord(item) || typeof item.name !== 'string' || !item.name) continue
      toolCalls.push({ name: item.name, args: decodeArgsRecord(item.args) })
    }
    return {
      type: 'PLANNER_RESPONSE',
      status: typeof parsed.status === 'string' ? parsed.status : undefined,
      thinking: typeof parsed.thinking === 'string' ? parsed.thinking : undefined,
      content: typeof parsed.content === 'string' ? parsed.content : undefined,
      inputTokens: typeof parsed.input_tokens === 'number' ? parsed.input_tokens : undefined,
      cacheReadTokens: typeof parsed.cache_read_tokens === 'number' ? parsed.cache_read_tokens : undefined,
      outputTokens: typeof parsed.output_tokens === 'number' ? parsed.output_tokens : undefined,
      toolCalls
    }
  }
  if (parsed.type === 'GENERIC' && typeof parsed.content === 'string') {
    return { type: 'GENERIC', content: parsed.content }
  }
  if (parsed.type === 'SYSTEM_MESSAGE' && typeof parsed.content === 'string') {
    return { type: 'SYSTEM_MESSAGE', content: parsed.content }
  }
  return undefined
}

/**
 * Bridges Antigravity CLI per-session JSONL transcripts into standard ACP v1.35 subagent updates
 * while backing off immediately if the agent begins emitting native `subagent_update` frames.
 */
export class AntigravitySubagentBridge {
  private sawNativeSubagentUpdate = false
  private syntheticDepth = 0
  private messageSeq = 0
  private stopWatchingParent?: () => void
  private readonly parentInvokes = new Map<string, ParentInvokeEntry>()
  private readonly parentQueue: string[] = []
  private readonly transcriptInvokeQueue: Array<{ prompt?: string; role?: string; typeName?: string }> = []
  private readonly children = new Map<string, ChildSubagentState>()

  constructor(
    private readonly rootSessionId: string,
    private readonly emitUpdate: ((notification: AcpSessionNotification) => void) | undefined,
    private readonly watchTranscript: AntigravityTranscriptWatcher | undefined
  ) {}

  observeUpdate(update: AcpSessionUpdate, sessionId?: string): void {
    if (sessionId && sessionId !== this.rootSessionId) return
    if (this.syntheticDepth > 0 || this.sawNativeSubagentUpdate) return
    if (update.sessionUpdate === 'subagent_update') {
      this.disableForNative()
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (!this.watchTranscript || !this.emitUpdate || !ANTIGRAVITY_UUID_PATTERN.test(this.rootSessionId)) return

    const existing = this.parentInvokes.get(update.toolCallId)
    if (!existing && !isInvokeSubagentUpdate(update.title, update.name)) return

    const args = decodeArgsRecord(update.rawInput)
    const prompt = readStringArg(args, 'Prompt', 'prompt')
    const role = readStringArg(args, 'Role', 'role')
    const typeName = readStringArg(args, 'TypeName', 'typeName')

    if (!existing) {
      const entry: ParentInvokeEntry = { toolCallId: update.toolCallId, prompt, role, typeName }
      this.parentInvokes.set(update.toolCallId, entry)
      this.parentQueue.push(update.toolCallId)
      this.ensureParentWatcher()
      return
    }

    if (prompt) existing.prompt = prompt
    if (role) existing.role = role
    if (typeName) existing.typeName = typeName

    if (existing.linkedChildId) {
      const child = this.children.get(existing.linkedChildId)
      if (child) this.updateChildMetadata(child, existing.role ?? existing.typeName, existing.prompt)
    }
  }

  close(): void {
    this.stopWatchingParent?.()
    this.stopWatchingParent = undefined
    for (const child of this.children.values()) {
      child.stopWatching?.()
      child.stopWatching = undefined
    }
    this.children.clear()
    this.parentInvokes.clear()
    this.parentQueue.length = 0
    this.transcriptInvokeQueue.length = 0
  }

  private disableForNative(): void {
    this.sawNativeSubagentUpdate = true
    this.close()
  }

  private emit(sessionId: string, update: AcpSessionUpdate): void {
    if (!this.emitUpdate || this.sawNativeSubagentUpdate) return
    this.syntheticDepth++
    try {
      this.emitUpdate({ sessionId, update })
    } finally {
      this.syntheticDepth--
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

  private ensureParentWatcher(): void {
    if (this.stopWatchingParent || !this.watchTranscript || this.sawNativeSubagentUpdate) return
    this.stopWatchingParent = this.watchTranscript(this.rootSessionId, (lines) => this.handleParentLines(lines))
  }

  private handleParentLines(lines: readonly string[]): void {
    if (this.sawNativeSubagentUpdate) return
    for (const line of lines) {
      const parsed = parseTranscriptLine(line)
      if (!parsed) continue
      if (parsed.type === 'PLANNER_RESPONSE') {
        for (const call of parsed.toolCalls) {
          if (call.name !== 'invoke_subagent') continue
          this.transcriptInvokeQueue.push({
            prompt: readStringArg(call.args, 'Prompt', 'prompt'),
            role: readStringArg(call.args, 'Role', 'role'),
            typeName: readStringArg(call.args, 'TypeName', 'typeName')
          })
        }
        continue
      }
      if (parsed.type === 'GENERIC') {
        const childId = extractCreatedSubagentId(parsed.content)
        if (childId) this.registerDiscoveredChild(childId)
        continue
      }
      if (parsed.type === 'SYSTEM_MESSAGE') {
        const message = extractSystemMessageSenderAndBody(parsed.content)
        if (!message?.sender) continue
        const child = this.children.get(message.sender)
        if (!child) continue
        if (message.body && child.lastReportedMessage !== message.body) {
          child.lastReportedMessage = message.body
          this.emitSessionTextMessage(child.sessionId, this.rootSessionId, message.body)
        }
        this.completeChild(child)
      }
    }
  }

  private nextUnlinkedParentInvoke(): ParentInvokeEntry | undefined {
    for (const id of this.parentQueue) {
      const entry = this.parentInvokes.get(id)
      if (entry && !entry.linkedChildId) return entry
    }
    return undefined
  }

  private registerDiscoveredChild(childId: string): void {
    if (this.children.has(childId) || !this.watchTranscript) return

    const transcriptMeta = this.transcriptInvokeQueue.shift()
    const parentEntry = this.nextUnlinkedParentInvoke()
    if (parentEntry) parentEntry.linkedChildId = childId

    const role = parentEntry?.role ?? transcriptMeta?.role
    const typeName = parentEntry?.typeName ?? transcriptMeta?.typeName
    const prompt = parentEntry?.prompt ?? transcriptMeta?.prompt
    const title = role || typeName || childId
    const description = truncateText(prompt, 160)

    const child: ChildSubagentState = {
      sessionId: childId,
      parentToolCallId: parentEntry?.toolCallId,
      title,
      prompt,
      toolSeq: 0,
      msgSeq: 0,
      thoughtSeq: 0,
      completed: false,
      handoffSent: false,
      pendingTools: []
    }
    this.children.set(childId, child)

    this.emit(this.rootSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: childId,
      title,
      ...(description && { description }),
      state: { state: 'running' }
    })

    if (parentEntry) {
      this.emit(this.rootSessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: parentEntry.toolCallId,
        content: [{ type: 'session', sessionId: childId }]
      })
    }

    if (prompt) {
      child.handoffSent = true
      this.emitSessionTextMessage(this.rootSessionId, childId, prompt)
    }

    child.stopWatching = this.watchTranscript(childId, (lines) => this.handleChildLines(child, lines))
  }

  private updateChildMetadata(child: ChildSubagentState, title: string | undefined, prompt: string | undefined): void {
    const nextTitle = title || child.title
    const nextPrompt = prompt || child.prompt
    const description = truncateText(nextPrompt, 160)
    if (nextTitle !== child.title || nextPrompt !== child.prompt) {
      child.title = nextTitle
      child.prompt = nextPrompt
      this.emit(this.rootSessionId, {
        sessionUpdate: 'subagent_update',
        sessionId: child.sessionId,
        ...(nextTitle && { title: nextTitle }),
        ...(description && { description })
      })
    }
    if (nextPrompt && !child.handoffSent) {
      child.handoffSent = true
      this.emitSessionTextMessage(this.rootSessionId, child.sessionId, nextPrompt)
    }
  }

  private handleChildLines(child: ChildSubagentState, lines: readonly string[]): void {
    if (this.sawNativeSubagentUpdate) return
    for (const line of lines) {
      const parsed = parseTranscriptLine(line)
      if (!parsed) continue
      if (parsed.type === 'SYSTEM_MESSAGE') {
        const message = extractSystemMessageSenderAndBody(parsed.content)
        if (message?.body && !child.handoffSent) {
          child.handoffSent = true
          child.prompt ??= message.body
          this.emit(this.rootSessionId, {
            sessionUpdate: 'subagent_update',
            sessionId: child.sessionId,
            ...(truncateText(message.body, 160) && { description: truncateText(message.body, 160) })
          })
          this.emitSessionTextMessage(this.rootSessionId, child.sessionId, message.body)
        }
        continue
      }
      if (parsed.type === 'GENERIC') {
        const pending = child.pendingTools.shift()
        if (pending?.kind === 'tool') {
          this.emit(child.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: pending.toolCallId,
            status: 'completed',
            rawOutput: parsed.content
          })
        }
        continue
      }

      if (parsed.thinking?.trim()) {
        this.emit(child.sessionId, {
          sessionUpdate: 'agent_thought_chunk',
          messageId: `${child.sessionId}:thought:${++child.thoughtSeq}`,
          content: { type: 'text', text: parsed.thinking }
        })
      }

      for (const call of parsed.toolCalls) {
        if (call.name === 'send_message') {
          child.pendingTools.push({ kind: 'session-message' })
          const messageText = readStringArg(call.args, 'Message', 'message')
          const recipient = readStringArg(call.args, 'Recipient', 'recipient') ?? this.rootSessionId
          if (messageText && child.lastReportedMessage !== messageText) {
            child.lastReportedMessage = messageText
            this.emitSessionTextMessage(child.sessionId, recipient, messageText)
          }
          continue
        }
        const toolCallId = `${child.sessionId}:tc:${++child.toolSeq}`
        child.pendingTools.push({ kind: 'tool', toolCallId })
        const locations = extractAntigravityToolLocations(call.args)
        this.emit(child.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: formatAntigravityToolTitle(call.name, call.args),
          name: call.name,
          kind: mapAntigravityToolKind(call.name),
          status: 'in_progress',
          rawInput: call.args,
          ...(locations.length > 0 && { locations })
        })
      }

      if (parsed.content?.trim()) {
        this.emit(child.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: `${child.sessionId}:msg:${++child.msgSeq}`,
          content: { type: 'text', text: parsed.content }
        })
      }

      const used = (parsed.inputTokens ?? 0) + (parsed.cacheReadTokens ?? 0) + (parsed.outputTokens ?? 0)
      if (used > 0) {
        this.emit(child.sessionId, {
          sessionUpdate: 'usage_update',
          used,
          size: 0
        })
      }

      if (parsed.status === 'DONE' && parsed.toolCalls.length === 0) {
        this.completeChild(child)
      }
    }
  }

  private completeChild(child: ChildSubagentState): void {
    if (child.completed) return
    child.completed = true
    for (const pending of child.pendingTools.splice(0)) {
      if (pending.kind === 'tool') {
        this.emit(child.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: pending.toolCallId,
          status: 'completed'
        })
      }
    }
    this.emit(this.rootSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: child.sessionId,
      state: { state: 'idle' }
    })
    child.stopWatching?.()
    child.stopWatching = undefined
  }
}

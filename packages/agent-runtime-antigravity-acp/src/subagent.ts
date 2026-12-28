import type { AcpContentBlock, AcpSessionNotification, AcpSessionUpdate } from '@cherrystudio/agent-runtime-acp/v1'

export const ANTIGRAVITY_UUID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

export type AntigravityTranscriptWatcher = (
  sessionId: string,
  onLines: (lines: readonly string[]) => void
) => () => void

export interface AntigravitySwarmMemberSnapshot {
  readonly name: string
  readonly conversationId: string
  readonly parentConversationId?: string
  readonly role?: string
  readonly phase?: string
  readonly desiredState?: string
  readonly wakeMode?: string
  readonly killed?: boolean
  readonly model?: string
  readonly workspaceMode?: string
  readonly workspace?: string
}

export interface AntigravitySwarmPlanThread {
  readonly id: string
  readonly title: string
  readonly goal?: string
  readonly tasks: readonly string[]
}

export interface AntigravitySwarmPlanSnapshot {
  readonly goal?: {
    readonly title?: string
    readonly line?: string
  }
  readonly tasks?: Readonly<Record<string, string>>
  readonly threads?: readonly AntigravitySwarmPlanThread[]
}

export interface AntigravitySwarmBoardMessage {
  readonly seq: number
  readonly agent: string
  readonly text: string
  readonly time?: string
  readonly kind?: string
  readonly channel?: string
}

export type AntigravitySwarmEvent =
  | {
      readonly kind: 'members'
      readonly title?: string
      readonly members: readonly AntigravitySwarmMemberSnapshot[]
    }
  | {
      readonly kind: 'board'
      readonly messages: readonly AntigravitySwarmBoardMessage[]
    }
  | {
      readonly kind: 'plan'
      readonly plan: AntigravitySwarmPlanSnapshot
    }

export type AntigravitySwarmWatcher = (sessionId: string, onEvent: (event: AntigravitySwarmEvent) => void) => () => void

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

interface ParentSwarmAddEntry {
  toolCallId: string
  name?: string
  brief?: string
  model?: string
  workspace?: string
  sharded: boolean
  linkedChildIds: string[]
}

interface ParsedSwarmAddedWorker {
  conversationId: string
  name?: string
  model?: string
  modelDisplayName?: string
  workspace?: string
}

type PendingChildTool =
  | {
      kind: 'tool'
      toolCallId: string
      isSwarmWait?: boolean
      swarmAdd?: { name?: string; brief?: string; model?: string; workspace?: string }
    }
  | { kind: 'session-message' }

interface ChildSubagentState {
  kind: 'subagent' | 'swarm'
  sessionId: string
  parentSessionId: string
  memberName?: string
  parentToolCallId?: string
  title?: string
  description?: string
  prompt?: string
  model?: string
  workspace?: string
  groupId?: string
  groupTitle?: string
  toolSeq: number
  msgSeq: number
  thoughtSeq: number
  state: 'running' | 'idle'
  stopReason?: 'end_turn' | 'cancelled'
  completed: boolean
  killed: boolean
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

export function extractAntigravityJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (isPlainRecord(raw)) return raw
  let text: string | undefined
  if (typeof raw === 'string') {
    text = raw
  } else if (Array.isArray(raw)) {
    const chunks: string[] = []
    for (const item of raw) {
      if (!isPlainRecord(item)) continue
      if (
        item.type === 'content' &&
        isPlainRecord(item.content) &&
        item.content.type === 'text' &&
        typeof item.content.text === 'string'
      ) {
        chunks.push(item.content.text)
      } else if (item.type === 'text' && typeof item.text === 'string') {
        chunks.push(item.text)
      }
    }
    if (chunks.length > 0) text = chunks.join('\n')
  }
  if (!text) return undefined
  const lineStartMatch = /(?:^|\r?\n)(\{[\s\S]*\})\s*$/.exec(text)
  const candidate =
    lineStartMatch?.[1] ??
    (() => {
      const start = text.indexOf('{')
      const end = text.lastIndexOf('}')
      return start >= 0 && end > start ? text.slice(start, end + 1) : undefined
    })()
  if (!candidate) return undefined
  try {
    const parsed: unknown = JSON.parse(candidate)
    return isPlainRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function parseSwarmAddedEntry(record: Record<string, unknown>): ParsedSwarmAddedWorker | undefined {
  const rawId = readStringArg(record, 'conversation_id', 'conversationId')
  if (!rawId || !ANTIGRAVITY_UUID_PATTERN.test(rawId)) return undefined
  return {
    conversationId: rawId,
    name: readStringArg(record, 'name'),
    model: readStringArg(record, 'model'),
    modelDisplayName: readStringArg(record, 'model_display_name', 'modelDisplayName'),
    workspace: readStringArg(record, 'workspace')
  }
}

export function extractSwarmAddedWorkers(raw: unknown): ParsedSwarmAddedWorker[] {
  const parsed = extractAntigravityJsonObject(raw)
  if (!parsed || parsed.status !== 'added') return []
  const single = parseSwarmAddedEntry(parsed)
  if (single) return [single]
  for (const key of ['workers', 'members', 'added'] as const) {
    const list = parsed[key]
    if (!Array.isArray(list)) continue
    const entries: ParsedSwarmAddedWorker[] = []
    for (const item of list) {
      if (!isPlainRecord(item)) continue
      const entry = parseSwarmAddedEntry(item)
      if (entry) entries.push(entry)
    }
    if (entries.length > 0) return entries
  }
  return []
}

function extractSwarmKilledTargets(raw: unknown): { names: string[]; conversationIds: string[] } | undefined {
  const parsed = extractAntigravityJsonObject(raw)
  if (!parsed || parsed.status !== 'killed') return undefined
  const names: string[] = []
  const conversationIds: string[] = []
  const singleName = readStringArg(parsed, 'name')
  if (singleName) names.push(singleName)
  for (const key of ['names', 'killed'] as const) {
    if (!Array.isArray(parsed[key])) continue
    for (const item of parsed[key] as unknown[]) {
      if (typeof item === 'string' && item.trim()) names.push(item.trim())
    }
  }
  const singleId = readStringArg(parsed, 'conversation_id', 'conversationId')
  if (singleId && ANTIGRAVITY_UUID_PATTERN.test(singleId)) conversationIds.push(singleId)
  for (const key of ['conversation_ids', 'conversationIds'] as const) {
    if (!Array.isArray(parsed[key])) continue
    for (const item of parsed[key] as unknown[]) {
      if (typeof item === 'string' && ANTIGRAVITY_UUID_PATTERN.test(item.trim())) {
        conversationIds.push(item.trim())
      }
    }
  }
  return names.length > 0 || conversationIds.length > 0 ? { names, conversationIds } : undefined
}

function isSwarmWaitOutput(content: string): boolean {
  return /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?(?:Duration:[^\r\n]*\r?\n)?Waiting for (?:any message|a message that calls on you)/m.test(
    content
  )
}

function extractLeadingMentions(text: string): string[] {
  const mentions: string[] = []
  let rest = text.trimStart()
  while (rest.startsWith('@')) {
    const match = /^@([a-z0-9][a-z0-9_-]*)(?=[\s,:;!?.)\]]|$)/i.exec(rest)
    if (!match?.[1]) break
    mentions.push(match[1].toLowerCase())
    rest = rest.slice(match[0].length).replace(/^[\s,:;]+/, '')
  }
  return mentions
}

function stripLeadingMentionPrefix(text: string, memberName: string | undefined): string {
  const trimmed = text.trim()
  if (!memberName) return trimmed
  const prefix = `@${memberName}`
  if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
    const after = trimmed.slice(prefix.length)
    if (!after || /^[\s,:;]/.test(after)) {
      const stripped = after.replace(/^[\s,:;]+/, '').trim()
      if (stripped) return stripped
    }
  }
  return trimmed
}

function formatSwarmDescription(model?: string, prompt?: string): string | undefined {
  const parts = [model?.trim(), truncateText(prompt, 120)].filter((part): part is string => Boolean(part))
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function isShardedMemberOf(baseName: string, memberName: string): boolean {
  if (!memberName.startsWith(`${baseName}-`)) return false
  return /^\d+$/.test(memberName.slice(baseName.length + 1))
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

function isSwarmToolName(name: unknown): boolean {
  return name === 'swarm' || name === 'post_message' || name === 'read_board' || name === 'swarm_wait'
}

function isSwarmToolUpdate(title: unknown, name: unknown): boolean {
  if (isSwarmToolName(name)) return true
  return typeof title === 'string' && /\b(?:swarm|post_message|read_board|swarm_wait)\b/i.test(title)
}

function isSwarmControlTool(title: unknown, name: unknown): boolean {
  if (name === 'swarm') return true
  return typeof title === 'string' && /\bswarm\b/i.test(title) && !/\bswarm_wait\b/i.test(title)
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

const MAX_PENDING_BOARD_MESSAGES = 200
const MAX_EMITTED_SWARM_MESSAGE_KEYS = 500

/**
 * Bridges Antigravity CLI per-session JSONL transcripts and swarm board/roster files into standard
 * ACP v1.35 subagent updates while backing off immediately if the agent emits native `subagent_update`.
 */
export class AntigravitySubagentBridge {
  private sawNativeSubagentUpdate = false
  private syntheticDepth = 0
  private messageSeq = 0
  private stopWatchingParent?: () => void
  private stopWatchingSwarm?: () => void
  private readonly parentInvokes = new Map<string, ParentInvokeEntry>()
  private readonly parentQueue: string[] = []
  private readonly transcriptInvokeQueue: Array<{ prompt?: string; role?: string; typeName?: string }> = []
  private readonly parentSwarmAdds = new Map<string, ParentSwarmAddEntry>()
  private readonly parentSwarmAddQueue: string[] = []
  private readonly transcriptSwarmAddMeta = new Map<string, { brief?: string; model?: string; workspace?: string }>()
  private readonly memberIdsByName = new Map<string, string>()
  private readonly planGroupsByMember = new Map<string, { groupId: string; groupTitle: string; taskSummary?: string }>()
  private readonly seenBoardSeqs = new Set<number>()
  private readonly pendingBoardMessages: AntigravitySwarmBoardMessage[] = []
  private readonly emittedSwarmMessages = new Set<string>()
  private readonly children = new Map<string, ChildSubagentState>()

  constructor(
    private readonly rootSessionId: string,
    private readonly emitUpdate: ((notification: AcpSessionNotification) => void) | undefined,
    private readonly watchTranscript: AntigravityTranscriptWatcher | undefined,
    private readonly watchSwarm?: AntigravitySwarmWatcher
  ) {}

  observeUpdate(update: AcpSessionUpdate, sessionId?: string): void {
    if (sessionId && sessionId !== this.rootSessionId) return
    if (this.syntheticDepth > 0 || this.sawNativeSubagentUpdate) return
    if (update.sessionUpdate === 'subagent_update') {
      this.disableForNative()
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if ((!this.watchTranscript && !this.watchSwarm) || !this.emitUpdate) return
    if (!ANTIGRAVITY_UUID_PATTERN.test(this.rootSessionId)) return

    const existingInvoke = this.parentInvokes.get(update.toolCallId)
    if (existingInvoke || isInvokeSubagentUpdate(update.title, update.name)) {
      if (!this.watchTranscript) return
      const args = decodeArgsRecord(update.rawInput)
      const prompt = readStringArg(args, 'Prompt', 'prompt')
      const role = readStringArg(args, 'Role', 'role')
      const typeName = readStringArg(args, 'TypeName', 'typeName')

      if (!existingInvoke) {
        const entry: ParentInvokeEntry = { toolCallId: update.toolCallId, prompt, role, typeName }
        this.parentInvokes.set(update.toolCallId, entry)
        this.parentQueue.push(update.toolCallId)
        this.ensureParentWatcher()
        return
      }

      if (prompt) existingInvoke.prompt = prompt
      if (role) existingInvoke.role = role
      if (typeName) existingInvoke.typeName = typeName

      if (existingInvoke.linkedChildId) {
        const child = this.children.get(existingInvoke.linkedChildId)
        if (child)
          this.updateChildMetadata(child, existingInvoke.role ?? existingInvoke.typeName, existingInvoke.prompt)
      }
      return
    }

    const existingSwarmAdd = this.parentSwarmAdds.get(update.toolCallId)
    if (!existingSwarmAdd && !isSwarmToolUpdate(update.title, update.name)) return

    this.ensureParentWatcher()
    this.ensureSwarmWatcher()

    if (!existingSwarmAdd && !isSwarmControlTool(update.title, update.name)) return

    const args = decodeArgsRecord(update.rawInput)
    const action = readStringArg(args, 'action')

    if (existingSwarmAdd || action === 'add') {
      const name = readStringArg(args, 'name')
      const brief = readStringArg(args, 'brief')
      const model = readStringArg(args, 'model')
      const workspace = readStringArg(args, 'workspace')
      const sharded =
        (Array.isArray(args.tasks) && args.tasks.length > 0) ||
        (typeof args.n === 'number' && Number.isInteger(args.n) && args.n > 1)

      let entry = existingSwarmAdd
      if (!entry) {
        entry = {
          toolCallId: update.toolCallId,
          name,
          brief,
          model,
          workspace,
          sharded,
          linkedChildIds: []
        }
        this.parentSwarmAdds.set(update.toolCallId, entry)
        this.parentSwarmAddQueue.push(update.toolCallId)
      } else {
        if (name) entry.name = name
        if (brief) entry.brief = brief
        if (model) entry.model = model
        if (workspace) entry.workspace = workspace
        if (sharded) entry.sharded = true
      }

      for (const child of this.children.values()) {
        if (child.kind === 'swarm' && !child.parentToolCallId && this.matchesSwarmAddEntry(entry, child.memberName)) {
          this.linkSwarmWorkerToParent(child, entry)
          this.updateSwarmWorkerMetadata(child, {
            title: child.memberName,
            model: child.model ?? entry.model,
            prompt: child.prompt ?? entry.brief,
            workspace: child.workspace ?? entry.workspace
          })
        }
      }

      for (const candidateOutput of [update.rawOutput, update.content]) {
        for (const worker of extractSwarmAddedWorkers(candidateOutput)) {
          this.registerSwarmWorker({
            conversationId: worker.conversationId,
            memberName: worker.name ?? (entry.sharded ? undefined : entry.name),
            model: worker.modelDisplayName ?? worker.model ?? entry.model,
            workspace: worker.workspace ?? entry.workspace,
            prompt: entry.brief,
            parentEntry: entry,
            initialState: 'running',
            watchTranscript: true
          })
        }
      }
      return
    }

    if (action === 'kill' && update.status === 'completed') {
      const targetName = readStringArg(args, 'name')
      if (targetName) this.killSwarmWorkersByName(targetName)
      const killedTargets = extractSwarmKilledTargets(update.rawOutput) ?? extractSwarmKilledTargets(update.content)
      if (killedTargets) this.applySwarmKilledTargets(killedTargets)
    }
  }

  close(): void {
    this.stopWatchingParent?.()
    this.stopWatchingParent = undefined
    this.stopWatchingSwarm?.()
    this.stopWatchingSwarm = undefined
    for (const child of this.children.values()) {
      child.stopWatching?.()
      child.stopWatching = undefined
    }
    this.children.clear()
    this.parentInvokes.clear()
    this.parentQueue.length = 0
    this.transcriptInvokeQueue.length = 0
    this.parentSwarmAdds.clear()
    this.parentSwarmAddQueue.length = 0
    this.transcriptSwarmAddMeta.clear()
    this.memberIdsByName.clear()
    this.planGroupsByMember.clear()
    this.seenBoardSeqs.clear()
    this.pendingBoardMessages.length = 0
    this.emittedSwarmMessages.clear()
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

  private emitSessionTextMessage(
    senderSessionId: string,
    recipientSessionId: string,
    text: string,
    messageId?: string
  ): void {
    const trimmed = text.trim()
    if (!trimmed) return
    const content: AcpContentBlock[] = [{ type: 'text', text: trimmed }]
    this.emit(this.rootSessionId, {
      sessionUpdate: 'session_message',
      messageId: messageId ?? `${this.rootSessionId}:msg:${++this.messageSeq}`,
      senderSessionId,
      recipientSessionId,
      content
    })
  }

  private emitDeduplicatedSwarmMessage(
    senderSessionId: string,
    recipientSessionId: string,
    text: string,
    messageId?: string
  ): void {
    const trimmed = text.trim()
    if (!trimmed) return
    const dedupKey = `${senderSessionId}\0${recipientSessionId}\0${trimmed}`
    if (this.emittedSwarmMessages.has(dedupKey)) return
    if (this.emittedSwarmMessages.size >= MAX_EMITTED_SWARM_MESSAGE_KEYS) {
      const oldest = this.emittedSwarmMessages.values().next().value
      if (oldest !== undefined) this.emittedSwarmMessages.delete(oldest)
    }
    this.emittedSwarmMessages.add(dedupKey)
    this.emitSessionTextMessage(senderSessionId, recipientSessionId, trimmed, messageId)
  }

  private ensureParentWatcher(): void {
    if (this.stopWatchingParent || !this.watchTranscript || this.sawNativeSubagentUpdate) return
    this.stopWatchingParent = this.watchTranscript(this.rootSessionId, (lines) => this.handleParentLines(lines))
  }

  private ensureSwarmWatcher(): void {
    if (this.stopWatchingSwarm || !this.watchSwarm || this.sawNativeSubagentUpdate) return
    this.stopWatchingSwarm = this.watchSwarm(this.rootSessionId, (event) => this.handleSwarmEvent(event))
  }

  private ensureChildWatcher(child: ChildSubagentState): void {
    if (child.stopWatching || child.killed || !this.watchTranscript || this.sawNativeSubagentUpdate) return
    child.stopWatching = this.watchTranscript(child.sessionId, (lines) => this.handleChildLines(child, lines))
  }

  private matchesSwarmAddEntry(entry: ParentSwarmAddEntry, memberName: string | undefined): boolean {
    if (!entry.name || !memberName) return false
    if (memberName === entry.name) return true
    return entry.sharded && isShardedMemberOf(entry.name, memberName)
  }

  private findMatchingParentSwarmAdd(memberName: string | undefined): ParentSwarmAddEntry | undefined {
    if (!memberName) return undefined
    for (let index = this.parentSwarmAddQueue.length - 1; index >= 0; index -= 1) {
      const entry = this.parentSwarmAdds.get(this.parentSwarmAddQueue[index])
      if (!entry) continue
      if (this.matchesSwarmAddEntry(entry, memberName)) return entry
    }
    return undefined
  }

  private linkSwarmWorkerToParent(child: ChildSubagentState, entry: ParentSwarmAddEntry): void {
    child.parentToolCallId = entry.toolCallId
    if (entry.linkedChildIds.includes(child.sessionId)) return
    entry.linkedChildIds.push(child.sessionId)
    this.emit(this.rootSessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: entry.toolCallId,
      content: entry.linkedChildIds.map((sessionId) => ({ type: 'session', sessionId }))
    })
  }

  private handleParentLines(lines: readonly string[]): void {
    if (this.sawNativeSubagentUpdate) return
    for (const line of lines) {
      const parsed = parseTranscriptLine(line)
      if (!parsed) continue
      if (parsed.type === 'PLANNER_RESPONSE') {
        for (const call of parsed.toolCalls) {
          if (call.name === 'invoke_subagent') {
            this.transcriptInvokeQueue.push({
              prompt: readStringArg(call.args, 'Prompt', 'prompt'),
              role: readStringArg(call.args, 'Role', 'role'),
              typeName: readStringArg(call.args, 'TypeName', 'typeName')
            })
            continue
          }
          if (call.name === 'swarm' && readStringArg(call.args, 'action') === 'add') {
            const memberName = readStringArg(call.args, 'name')
            if (memberName) {
              this.transcriptSwarmAddMeta.set(memberName, {
                brief: readStringArg(call.args, 'brief'),
                model: readStringArg(call.args, 'model'),
                workspace: readStringArg(call.args, 'workspace')
              })
            }
          }
        }
        continue
      }
      if (parsed.type === 'GENERIC') {
        const childId = extractCreatedSubagentId(parsed.content)
        if (childId) {
          this.registerDiscoveredChild(childId)
          continue
        }
        const addedWorkers = extractSwarmAddedWorkers(parsed.content)
        if (addedWorkers.length > 0) {
          for (const worker of addedWorkers) {
            const transcriptMeta = worker.name ? this.transcriptSwarmAddMeta.get(worker.name) : undefined
            this.registerSwarmWorker({
              conversationId: worker.conversationId,
              memberName: worker.name,
              model: worker.modelDisplayName ?? worker.model ?? transcriptMeta?.model,
              workspace: worker.workspace ?? transcriptMeta?.workspace,
              prompt: transcriptMeta?.brief,
              initialState: 'running',
              watchTranscript: true
            })
          }
          continue
        }
        const killedTargets = extractSwarmKilledTargets(parsed.content)
        if (killedTargets) this.applySwarmKilledTargets(killedTargets)
        continue
      }
      if (parsed.type === 'SYSTEM_MESSAGE') {
        const message = extractSystemMessageSenderAndBody(parsed.content)
        if (!message?.sender) continue
        const child = this.children.get(message.sender)
        if (!child || child.kind !== 'subagent') continue
        if (message.body && child.lastReportedMessage !== message.body) {
          child.lastReportedMessage = message.body
          this.emitSessionTextMessage(child.sessionId, this.rootSessionId, message.body)
        }
        this.completeChild(child)
      }
    }
  }

  private handleSwarmEvent(event: AntigravitySwarmEvent): void {
    if (this.sawNativeSubagentUpdate) return
    if (event.kind === 'members') {
      for (const member of event.members) {
        if (member.role === 'coordinator' || member.conversationId === this.rootSessionId) continue
        if (!ANTIGRAVITY_UUID_PATTERN.test(member.conversationId)) continue

        const isKilled = member.killed === true || member.phase === 'KILLED'
        const isStopped = !isKilled && member.phase === 'STOPPED'
        const isWorking = !isKilled && !isStopped && member.wakeMode === 'working'
        const isWaiting = !isKilled && !isStopped && (member.wakeMode === 'mentions' || member.wakeMode === 'any')

        this.memberIdsByName.set(member.name, member.conversationId)
        const existing = this.children.get(member.conversationId)
        const parentSessionId =
          member.parentConversationId &&
          member.parentConversationId !== member.conversationId &&
          ANTIGRAVITY_UUID_PATTERN.test(member.parentConversationId)
            ? member.parentConversationId
            : this.rootSessionId
        if (!existing) {
          const transcriptMeta = this.transcriptSwarmAddMeta.get(member.name)
          this.registerSwarmWorker({
            conversationId: member.conversationId,
            parentSessionId,
            memberName: member.name,
            model: member.model ?? transcriptMeta?.model,
            workspace: member.workspace ?? transcriptMeta?.workspace,
            prompt: transcriptMeta?.brief,
            initialState: isWorking ? 'running' : 'idle',
            initialStopReason: isWorking ? undefined : isKilled || isStopped ? 'cancelled' : 'end_turn',
            killed: isKilled,
            watchTranscript: !isKilled
          })
          continue
        }

        if (existing.kind !== 'swarm') continue
        if (parentSessionId !== this.rootSessionId && existing.parentSessionId === this.rootSessionId) {
          existing.parentSessionId = parentSessionId
        }
        const parentEntry = existing.parentToolCallId
          ? this.parentSwarmAdds.get(existing.parentToolCallId)
          : existing.parentSessionId === this.rootSessionId
            ? this.findMatchingParentSwarmAdd(member.name)
            : undefined
        if (parentEntry && !existing.parentToolCallId) {
          this.linkSwarmWorkerToParent(existing, parentEntry)
        }
        const planGroup = this.planGroupsByMember.get(member.name)
        this.updateSwarmWorkerMetadata(existing, {
          title: member.name,
          model: existing.model ?? member.model ?? parentEntry?.model,
          prompt: existing.prompt ?? parentEntry?.brief ?? planGroup?.taskSummary,
          workspace: member.workspace ?? existing.workspace ?? parentEntry?.workspace,
          groupId: planGroup?.groupId,
          groupTitle: planGroup?.groupTitle
        })

        if (isKilled) {
          this.killSwarmWorker(existing)
        } else if (isStopped) {
          this.setSwarmWorkerState(existing, 'idle', 'cancelled')
        } else if (isWorking) {
          this.ensureChildWatcher(existing)
          this.setSwarmWorkerState(existing, 'running')
        } else if (isWaiting) {
          this.setSwarmWorkerState(existing, 'idle', 'end_turn')
        }
      }
      this.flushPendingBoardMessages()
      return
    }

    if (event.kind === 'plan') {
      this.planGroupsByMember.clear()
      const tasks = event.plan.tasks ?? {}
      for (const thread of event.plan.threads ?? []) {
        for (const memberName of thread.tasks) {
          this.planGroupsByMember.set(memberName, {
            groupId: thread.id,
            groupTitle: thread.title,
            ...(tasks[memberName] && { taskSummary: tasks[memberName] })
          })
        }
      }
      for (const [memberName, taskSummary] of Object.entries(tasks)) {
        if (!this.planGroupsByMember.has(memberName)) {
          this.planGroupsByMember.set(memberName, { groupId: '', groupTitle: '', taskSummary })
        }
      }
      for (const child of this.children.values()) {
        if (child.kind !== 'swarm' || !child.memberName) continue
        const planGroup = this.planGroupsByMember.get(child.memberName)
        if (!planGroup) continue
        this.updateSwarmWorkerMetadata(child, {
          ...(planGroup.groupId && { groupId: planGroup.groupId }),
          ...(planGroup.groupTitle && { groupTitle: planGroup.groupTitle }),
          ...(!child.prompt && planGroup.taskSummary && { prompt: planGroup.taskSummary })
        })
      }
      return
    }

    for (const msg of event.messages) {
      if (this.seenBoardSeqs.has(msg.seq)) continue
      if (!this.tryProcessBoardMessage(msg)) {
        if (this.pendingBoardMessages.length < MAX_PENDING_BOARD_MESSAGES) {
          this.pendingBoardMessages.push(msg)
        }
      }
    }
  }

  private flushPendingBoardMessages(): void {
    if (this.pendingBoardMessages.length === 0) return
    const remaining: AntigravitySwarmBoardMessage[] = []
    for (const msg of this.pendingBoardMessages) {
      if (this.seenBoardSeqs.has(msg.seq)) continue
      if (!this.tryProcessBoardMessage(msg)) remaining.push(msg)
    }
    this.pendingBoardMessages.length = 0
    this.pendingBoardMessages.push(...remaining)
  }

  private resolveSwarmMentionRecipients(text: string, senderSessionId: string, fallbackToRoot: boolean): string[] {
    const mentions = extractLeadingMentions(text)
    const recipients: string[] = []
    const addRecipient = (id: string) => {
      if (id !== senderSessionId && !recipients.includes(id)) recipients.push(id)
    }

    for (const mention of mentions) {
      if (mention === 'coordinator') {
        addRecipient(this.rootSessionId)
        continue
      }
      if (mention === 'all') {
        if (senderSessionId === this.rootSessionId) {
          for (const child of this.children.values()) {
            if (child.kind === 'swarm' && !child.killed) addRecipient(child.sessionId)
          }
        } else {
          addRecipient(this.rootSessionId)
        }
        continue
      }
      const exactId = this.memberIdsByName.get(mention)
      if (exactId) {
        addRecipient(exactId)
        continue
      }
      for (const [name, id] of this.memberIdsByName) {
        if (isShardedMemberOf(mention, name)) addRecipient(id)
      }
    }

    if (recipients.length === 0 && fallbackToRoot && senderSessionId !== this.rootSessionId) {
      recipients.push(this.rootSessionId)
    }
    return recipients
  }

  private tryProcessBoardMessage(msg: AntigravitySwarmBoardMessage): boolean {
    const senderSessionId = msg.agent === 'coordinator' ? this.rootSessionId : this.memberIdsByName.get(msg.agent)
    if (!senderSessionId) return false

    const recipients = this.resolveSwarmMentionRecipients(msg.text, senderSessionId, msg.agent !== 'coordinator')
    if (recipients.length === 0) {
      if (msg.kind === 'brief') return false
      this.seenBoardSeqs.add(msg.seq)
      return true
    }

    this.seenBoardSeqs.add(msg.seq)
    if (msg.kind === 'brief' && senderSessionId === this.rootSessionId) {
      for (const recipientId of recipients) {
        const child = this.children.get(recipientId)
        if (!child) continue
        const body = stripLeadingMentionPrefix(msg.text, child.memberName)
        if (!child.prompt) {
          this.updateSwarmWorkerMetadata(child, { prompt: body })
        }
        if (!child.handoffSent) {
          child.handoffSent = true
          this.emitDeduplicatedSwarmMessage(
            this.rootSessionId,
            recipientId,
            body,
            `${this.rootSessionId}:board:${msg.seq}:${recipientId}`
          )
        }
      }
      return true
    }

    for (const recipientId of recipients) {
      if (recipientId === this.rootSessionId) {
        const senderChild = this.children.get(senderSessionId)
        if (senderChild) senderChild.lastReportedMessage = msg.text.trim()
      }
      this.emitDeduplicatedSwarmMessage(
        senderSessionId,
        recipientId,
        msg.text,
        `${this.rootSessionId}:board:${msg.seq}:${recipientId}`
      )
    }
    return true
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
      kind: 'subagent',
      sessionId: childId,
      parentSessionId: this.rootSessionId,
      parentToolCallId: parentEntry?.toolCallId,
      title,
      description,
      prompt,
      toolSeq: 0,
      msgSeq: 0,
      thoughtSeq: 0,
      state: 'running',
      completed: false,
      killed: false,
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

  private buildSwarmMeta(
    child: Pick<ChildSubagentState, 'model' | 'groupId' | 'groupTitle'>
  ): Record<string, unknown> | undefined {
    const meta: Record<string, unknown> = {}
    if (child.model) meta.model = child.model
    if (child.groupId) meta.groupId = child.groupId
    if (child.groupTitle) meta.groupTitle = child.groupTitle
    return Object.keys(meta).length > 0 ? { 'cherry.swarm': meta } : undefined
  }

  private registerSwarmWorker(input: {
    conversationId: string
    parentSessionId?: string
    memberName?: string
    model?: string
    workspace?: string
    prompt?: string
    parentEntry?: ParentSwarmAddEntry
    initialState: 'running' | 'idle'
    initialStopReason?: 'end_turn' | 'cancelled'
    killed?: boolean
    watchTranscript: boolean
  }): void {
    const existing = this.children.get(input.conversationId)
    const parentSessionId =
      input.parentSessionId &&
      input.parentSessionId !== input.conversationId &&
      ANTIGRAVITY_UUID_PATTERN.test(input.parentSessionId)
        ? input.parentSessionId
        : this.rootSessionId
    const parentEntry =
      input.parentEntry ??
      (parentSessionId === this.rootSessionId ? this.findMatchingParentSwarmAdd(input.memberName) : undefined)
    if (input.memberName) this.memberIdsByName.set(input.memberName, input.conversationId)
    const planGroup = input.memberName ? this.planGroupsByMember.get(input.memberName) : undefined

    if (existing) {
      if (existing.kind !== 'swarm') return
      if (parentSessionId !== this.rootSessionId && existing.parentSessionId === this.rootSessionId) {
        existing.parentSessionId = parentSessionId
      }
      if (parentEntry && !existing.parentToolCallId) {
        this.linkSwarmWorkerToParent(existing, parentEntry)
      }
      this.updateSwarmWorkerMetadata(existing, {
        title: input.memberName ?? existing.memberName,
        model: input.model ?? parentEntry?.model,
        prompt: input.prompt ?? parentEntry?.brief ?? planGroup?.taskSummary,
        workspace: input.workspace ?? parentEntry?.workspace,
        ...(planGroup?.groupId && { groupId: planGroup.groupId }),
        ...(planGroup?.groupTitle && { groupTitle: planGroup.groupTitle })
      })
      if (input.killed) {
        this.killSwarmWorker(existing)
      } else if (input.watchTranscript) {
        this.ensureChildWatcher(existing)
      }
      return
    }

    const memberName = input.memberName
    const prompt = input.prompt ?? parentEntry?.brief ?? planGroup?.taskSummary
    const model = input.model ?? parentEntry?.model
    const workspace = input.workspace ?? parentEntry?.workspace
    const groupId = planGroup?.groupId || undefined
    const groupTitle = planGroup?.groupTitle || undefined
    const title = memberName || input.conversationId
    const description = formatSwarmDescription(model, prompt)
    const state = input.killed ? 'idle' : input.initialState
    const stopReason =
      state === 'idle' ? (input.initialStopReason ?? (input.killed ? 'cancelled' : 'end_turn')) : undefined

    const child: ChildSubagentState = {
      kind: 'swarm',
      sessionId: input.conversationId,
      parentSessionId,
      memberName,
      parentToolCallId: parentEntry?.toolCallId,
      title,
      description,
      prompt,
      model,
      workspace,
      groupId,
      groupTitle,
      toolSeq: 0,
      msgSeq: 0,
      thoughtSeq: 0,
      state,
      stopReason,
      completed: false,
      killed: Boolean(input.killed),
      handoffSent: false,
      pendingTools: []
    }
    this.children.set(input.conversationId, child)

    const _meta = this.buildSwarmMeta(child)
    this.emit(child.parentSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: input.conversationId,
      title,
      ...(description && { description }),
      ...(workspace && { cwd: workspace }),
      ...(_meta && { _meta }),
      state: state === 'running' ? { state: 'running' } : { state: 'idle', ...(stopReason && { stopReason }) }
    })

    if (parentEntry) {
      this.linkSwarmWorkerToParent(child, parentEntry)
    }

    if (prompt) {
      child.handoffSent = true
      this.emitDeduplicatedSwarmMessage(child.parentSessionId, input.conversationId, prompt)
    }

    if (input.watchTranscript && !child.killed) {
      this.ensureChildWatcher(child)
    }
    this.flushPendingBoardMessages()
  }

  private updateChildMetadata(child: ChildSubagentState, title: string | undefined, prompt: string | undefined): void {
    const nextTitle = title || child.title
    const nextPrompt = prompt || child.prompt
    const description = truncateText(nextPrompt, 160)
    if (nextTitle !== child.title || nextPrompt !== child.prompt) {
      child.title = nextTitle
      child.prompt = nextPrompt
      child.description = description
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

  private updateSwarmWorkerMetadata(
    child: ChildSubagentState,
    patch: {
      title?: string
      model?: string
      prompt?: string
      workspace?: string
      groupId?: string
      groupTitle?: string
    }
  ): void {
    const nextTitle = patch.title || child.title
    const nextModel = patch.model || child.model
    const nextPrompt = patch.prompt || child.prompt
    const nextWorkspace = patch.workspace || child.workspace
    const nextGroupId = patch.groupId || child.groupId
    const nextGroupTitle = patch.groupTitle || child.groupTitle
    const nextDescription = formatSwarmDescription(nextModel, nextPrompt)
    const changed =
      nextTitle !== child.title ||
      nextDescription !== child.description ||
      nextWorkspace !== child.workspace ||
      nextModel !== child.model ||
      nextGroupId !== child.groupId ||
      nextGroupTitle !== child.groupTitle
    child.model = nextModel
    child.prompt = nextPrompt
    child.groupId = nextGroupId
    child.groupTitle = nextGroupTitle
    if (changed) {
      child.title = nextTitle
      child.workspace = nextWorkspace
      child.description = nextDescription
      const _meta = this.buildSwarmMeta(child)
      this.emit(child.parentSessionId, {
        sessionUpdate: 'subagent_update',
        sessionId: child.sessionId,
        ...(nextTitle && { title: nextTitle }),
        ...(nextDescription && { description: nextDescription }),
        ...(nextWorkspace && { cwd: nextWorkspace }),
        ...(_meta && { _meta })
      })
    }
    if (nextPrompt && !child.handoffSent) {
      child.handoffSent = true
      this.emitDeduplicatedSwarmMessage(child.parentSessionId, child.sessionId, nextPrompt)
    }
  }

  private setSwarmWorkerState(
    child: ChildSubagentState,
    nextState: 'running' | 'idle',
    stopReason?: 'end_turn' | 'cancelled'
  ): void {
    if (child.killed && nextState === 'running') return
    const resolvedStopReason = nextState === 'idle' ? (stopReason ?? child.stopReason ?? 'end_turn') : undefined
    if (child.state === nextState && child.stopReason === resolvedStopReason) return
    child.state = nextState
    child.stopReason = resolvedStopReason
    if (nextState === 'idle') {
      for (const pending of child.pendingTools.splice(0)) {
        if (pending.kind === 'tool') {
          this.emit(child.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: pending.toolCallId,
            status: 'completed'
          })
        }
      }
    }
    this.emit(child.parentSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: child.sessionId,
      state:
        nextState === 'running'
          ? { state: 'running' }
          : { state: 'idle', ...(resolvedStopReason && { stopReason: resolvedStopReason }) }
    })
  }

  private killSwarmWorker(child: ChildSubagentState): void {
    if (child.killed) return
    child.killed = true
    if (child.state === 'running') {
      this.setSwarmWorkerState(child, 'idle', 'cancelled')
    }
    child.stopWatching?.()
    child.stopWatching = undefined
  }

  private killSwarmWorkersByName(targetName: string): void {
    for (const child of this.children.values()) {
      if (child.kind !== 'swarm' || !child.memberName) continue
      if (child.memberName === targetName || isShardedMemberOf(targetName, child.memberName)) {
        this.killSwarmWorker(child)
      }
    }
  }

  private applySwarmKilledTargets(targets: { names: string[]; conversationIds: string[] }): void {
    for (const id of targets.conversationIds) {
      const child = this.children.get(id)
      if (child?.kind === 'swarm') this.killSwarmWorker(child)
    }
    for (const name of targets.names) {
      this.killSwarmWorkersByName(name)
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
          const description =
            child.kind === 'swarm' ? formatSwarmDescription(child.model, message.body) : truncateText(message.body, 160)
          child.description = description
          this.emit(this.rootSessionId, {
            sessionUpdate: 'subagent_update',
            sessionId: child.sessionId,
            ...(description && { description })
          })
          if (child.kind === 'swarm') {
            this.emitDeduplicatedSwarmMessage(this.rootSessionId, child.sessionId, message.body)
          } else {
            this.emitSessionTextMessage(this.rootSessionId, child.sessionId, message.body)
          }
        }
        continue
      }
      if (parsed.type === 'GENERIC') {
        const pending = child.pendingTools.shift()
        if (pending?.kind === 'tool') {
          const addedHelpers = pending.swarmAdd ? extractSwarmAddedWorkers(parsed.content) : []
          this.emit(child.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: pending.toolCallId,
            status: 'completed',
            rawOutput: parsed.content,
            ...(addedHelpers.length > 0 && {
              content: addedHelpers.map((helper) => ({ type: 'session' as const, sessionId: helper.conversationId }))
            })
          })
          for (const helper of addedHelpers) {
            this.registerSwarmWorker({
              conversationId: helper.conversationId,
              parentSessionId: child.sessionId,
              memberName: helper.name ?? pending.swarmAdd?.name,
              model: helper.modelDisplayName ?? helper.model ?? pending.swarmAdd?.model,
              workspace: helper.workspace ?? pending.swarmAdd?.workspace,
              prompt: pending.swarmAdd?.brief,
              initialState: 'running',
              watchTranscript: true
            })
          }
          if (child.kind === 'swarm' && (pending.isSwarmWait || isSwarmWaitOutput(parsed.content))) {
            this.setSwarmWorkerState(child, 'idle', 'end_turn')
          }
        }
        continue
      }

      const hasActiveWork =
        Boolean(parsed.thinking?.trim()) ||
        Boolean(parsed.content?.trim()) ||
        parsed.toolCalls.some((call) => call.name !== 'swarm_wait')
      if (child.kind === 'swarm' && !child.killed && child.state === 'idle' && hasActiveWork) {
        this.setSwarmWorkerState(child, 'running')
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
        if (call.name === 'post_message' && child.kind === 'swarm') {
          child.pendingTools.push({ kind: 'session-message' })
          const messageText = readStringArg(call.args, 'text', 'Text')
          if (messageText) {
            const recipients = this.resolveSwarmMentionRecipients(messageText, child.sessionId, true)
            for (const recipient of recipients) {
              if (recipient === this.rootSessionId) child.lastReportedMessage = messageText
              this.emitDeduplicatedSwarmMessage(child.sessionId, recipient, messageText)
            }
          }
          continue
        }
        const toolCallId = `${child.sessionId}:tc:${++child.toolSeq}`
        const swarmAdd =
          call.name === 'swarm' && readStringArg(call.args, 'action') === 'add'
            ? {
                name: readStringArg(call.args, 'name'),
                brief: readStringArg(call.args, 'brief'),
                model: readStringArg(call.args, 'model'),
                workspace: readStringArg(call.args, 'workspace')
              }
            : undefined
        child.pendingTools.push({
          kind: 'tool',
          toolCallId,
          ...(call.name === 'swarm_wait' && { isSwarmWait: true }),
          ...(swarmAdd && { swarmAdd })
        })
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
        if (child.kind === 'swarm') {
          this.setSwarmWorkerState(child, 'idle', 'end_turn')
        } else {
          this.completeChild(child)
        }
      }
    }
  }

  private completeChild(child: ChildSubagentState): void {
    if (child.completed) return
    child.completed = true
    child.state = 'idle'
    child.stopReason = 'end_turn'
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

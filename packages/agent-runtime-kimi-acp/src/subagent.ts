import path from 'node:path'

import type {
  AcpContentBlock,
  AcpSessionNotification,
  AcpSessionUpdate,
  AcpSubagentUpdate
} from '@cherrystudio/agent-runtime-acp/v1'

export type KimiSubagentWatcherEvent = {
  readonly kind: 'lines'
  readonly agentId: string
  readonly lines: readonly string[]
}

export type KimiSubagentWatcher = (sessionId: string, onEvent: (event: KimiSubagentWatcherEvent) => void) => () => void

type ToolCallUpdateShape = Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' }>
type ToolKind = NonNullable<ToolCallUpdateShape['kind']>
type ToolLocation = NonNullable<ToolCallUpdateShape['locations']>[number]
type SubagentState = NonNullable<AcpSubagentUpdate['state']>

interface ParentToolEntry {
  toolCallId: string
  rawTitle?: string
  linkedChildId?: string
}

interface ChildSubagentState {
  subagentId: string
  childSessionId: string
  parentSessionId: string
  rawParentToolCallId?: string
  acpParentToolCallId?: string
  title?: string
  descriptionMeta?: string
  stateKey?: string
  toolSeq: number
  msgSeq: number
  thoughtSeq: number
  announced: boolean
  linkedParent: boolean
  completed: boolean
  handoffSent: boolean
  lastResultSummary?: string
  pendingTools: Array<{ toolCallId: string }>
  bufferedLines: string[]
}

const GENERIC_PARENT_TITLES = new Set(['toolcall', 'tool_call', 'agent', 'task', 'subagent'])

function isSafePathSegment(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  if (/[/\\]/.test(trimmed)) return false
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 32) return false
  }
  return true
}

export function isSafeKimiSessionId(sessionId: string): boolean {
  return isSafePathSegment(sessionId)
}

export function isSafeKimiAgentId(agentId: string): boolean {
  return isSafePathSegment(agentId)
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

function isKimiSubagentTrigger(
  update: Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
): boolean {
  if (update.kind === 'other') return true
  const name = nonEmptyString(update.name)?.toLowerCase()
  if (name === 'agent' || name === 'task' || name === 'subagent' || name === 'agentswarm') return true
  const title = nonEmptyString(update.title)
  if (title && /\b(?:agent|task|subagent)\b/i.test(title)) return true
  if (isPlainRecord(update.rawInput)) {
    if (
      nonEmptyString(update.rawInput.prompt) ||
      nonEmptyString(update.rawInput.subagent_type) ||
      nonEmptyString(update.rawInput.subagentType)
    ) {
      return true
    }
  }
  return false
}

function mapKimiToolKind(name: string): ToolKind {
  switch (name) {
    case 'Read':
    case 'ReadFile':
    case 'ReadMediaFile':
    case 'Glob':
    case 'Grep':
    case 'Find':
      return 'read'
    case 'Write':
    case 'WriteFile':
    case 'Edit':
    case 'StrReplaceFile':
      return 'edit'
    case 'Bash':
    case 'Terminal':
    case 'Shell':
      return 'execute'
    case 'WebFetch':
    case 'FetchURL':
    case 'WebSearch':
    case 'SearchWeb':
      return 'fetch'
    case 'Think':
      return 'think'
    default:
      return 'other'
  }
}

function extractKimiToolLocations(args: Record<string, unknown>): ToolLocation[] {
  const seen = new Set<string>()
  const locations: ToolLocation[] = []
  for (const key of ['path', 'file_path', 'filePath'] as const) {
    const raw = nonEmptyString(args[key])
    if (!raw || !path.isAbsolute(raw) || seen.has(raw)) continue
    seen.add(raw)
    locations.push({ path: raw })
  }
  return locations
}

function formatKimiToolTitle(name: string, args: Record<string, unknown>): string {
  const description = nonEmptyString(args.description) ?? nonEmptyString(args.summary)
  if (description) return description
  const command = nonEmptyString(args.command) ?? nonEmptyString(args.cmd)
  if (command) return truncateText(command, 96) ?? name
  const filePath = nonEmptyString(args.path) ?? nonEmptyString(args.file_path) ?? nonEmptyString(args.filePath)
  if (filePath) {
    const base = path.posix.basename(filePath.replace(/\\/g, '/')) || filePath
    return `${name} ${base}`
  }
  const pattern = nonEmptyString(args.pattern) ?? nonEmptyString(args.query)
  if (pattern) return `${name} ${truncateText(pattern, 72) ?? ''}`.trim()
  return name
}

function readKimiUsageUsed(record: Record<string, unknown>): number | undefined {
  let total = 0
  for (const key of [
    'inputOther',
    'output',
    'inputCacheRead',
    'inputCacheCreation',
    'input',
    'inputTokens',
    'outputTokens'
  ] as const) {
    const val = record[key]
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) total += Math.trunc(val)
  }
  return total > 0 ? total : undefined
}

function extractInputPromptText(input: unknown): string | undefined {
  if (typeof input === 'string') return nonEmptyString(input)
  if (!Array.isArray(input)) return undefined
  const chunks: string[] = []
  for (const item of input) {
    if (!isPlainRecord(item)) continue
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      chunks.push(item.text.trim())
    }
  }
  return chunks.length > 0 ? chunks.join('\n') : undefined
}

function extractRawAcpToolCallId(toolCallId: string): string {
  const idx = toolCallId.indexOf(':')
  return idx >= 0 ? toolCallId.slice(idx + 1) : toolCallId
}

/**
 * Bridges Kimi CLI's local `agents/main/wire.jsonl` and per-subagent `wire.jsonl`
 * logs into standard ACP `subagent_update`, `session_message`, and child session streams.
 */
export class KimiSubagentBridge {
  private sawNativeSubagentUpdate = false
  private closed = false
  private syntheticDepth = 0
  private messageSeq = 0
  private stopWatching?: () => void
  private readonly parentTools = new Map<string, ParentToolEntry>()
  private readonly rawToAcpToolId = new Map<string, string>()
  private readonly children = new Map<string, ChildSubagentState>()

  constructor(
    private readonly rootSessionId: string,
    private readonly emitUpdate: ((notification: AcpSessionNotification) => void) | undefined,
    private readonly watchSubagents: KimiSubagentWatcher | undefined
  ) {}

  observeUpdate(update: AcpSessionUpdate, sessionId?: string): void {
    if (sessionId && sessionId !== this.rootSessionId) return
    if (this.closed || this.syntheticDepth > 0 || this.sawNativeSubagentUpdate) return
    if (update.sessionUpdate === 'subagent_update') {
      this.disableForNative()
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (!this.watchSubagents || !this.emitUpdate || !isSafeKimiSessionId(this.rootSessionId)) return

    const acpToolId = update.toolCallId
    const rawToolId = extractRawAcpToolCallId(acpToolId)
    if (rawToolId) this.rawToAcpToolId.set(rawToolId, acpToolId)

    const existing = this.parentTools.get(acpToolId)
    const shouldTrack = Boolean(existing) || isKimiSubagentTrigger(update)
    if (!shouldTrack) return

    const entry: ParentToolEntry = existing ?? { toolCallId: acpToolId }
    if (typeof update.title === 'string') entry.rawTitle = update.title
    this.parentTools.set(acpToolId, entry)

    for (const child of this.children.values()) {
      if (
        !child.linkedParent &&
        child.parentSessionId === this.rootSessionId &&
        child.rawParentToolCallId &&
        (child.rawParentToolCallId === acpToolId || child.rawParentToolCallId === rawToolId)
      ) {
        this.linkParentTool(child, acpToolId)
      }
    }

    if (entry.linkedChildId && (update.status === 'completed' || update.status === 'failed')) {
      const child = this.children.get(entry.linkedChildId)
      if (child && !child.completed) {
        this.completeChild(child, update.status === 'failed' ? 'refusal' : 'end_turn')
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
    this.rawToAcpToolId.clear()
  }

  private disableForNative(): void {
    this.sawNativeSubagentUpdate = true
    this.close()
  }

  private ensureWatcher(): void {
    if (this.closed || this.stopWatching || !this.watchSubagents || this.sawNativeSubagentUpdate) return
    this.stopWatching = this.watchSubagents(this.rootSessionId, (event) => {
      if (this.closed || this.sawNativeSubagentUpdate) return
      if (event.agentId === 'main') this.handleMainLines(event.lines)
      else this.handleChildLines(event.agentId, event.lines)
    })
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

  private childSessionIdFor(subagentId: string): string {
    return `${this.rootSessionId}:${subagentId}`
  }

  private getOrCreateChild(subagentId: string): ChildSubagentState {
    let child = this.children.get(subagentId)
    if (!child) {
      child = {
        subagentId,
        childSessionId: this.childSessionIdFor(subagentId),
        parentSessionId: this.rootSessionId,
        toolSeq: 0,
        msgSeq: 0,
        thoughtSeq: 0,
        announced: false,
        linkedParent: false,
        completed: false,
        handoffSent: false,
        pendingTools: [],
        bufferedLines: []
      }
      this.children.set(subagentId, child)
    }
    return child
  }

  private announceChild(child: ChildSubagentState, state: SubagentState): void {
    const title = child.title ?? child.subagentId
    const stopReason = 'stopReason' in state && typeof state.stopReason === 'string' ? state.stopReason : ''
    const nextStateKey = `${title}\0${child.descriptionMeta ?? ''}\0${state.state}\0${stopReason}`
    if (child.stateKey === nextStateKey) return
    child.stateKey = nextStateKey
    child.announced = true
    this.emit(child.parentSessionId, {
      sessionUpdate: 'subagent_update',
      sessionId: child.childSessionId,
      title,
      ...(child.descriptionMeta && { description: child.descriptionMeta }),
      state
    })
    if (child.bufferedLines.length > 0) {
      const queued = child.bufferedLines.splice(0)
      this.processChildLines(child, queued)
    }
  }

  private linkParentTool(child: ChildSubagentState, resolvedToolCallId: string): void {
    if (child.linkedParent) return
    child.linkedParent = true
    child.acpParentToolCallId = resolvedToolCallId
    const parentEntry = this.parentTools.get(resolvedToolCallId)
    if (parentEntry) parentEntry.linkedChildId = child.subagentId
    const shouldSetTitle = Boolean(child.title && (!parentEntry || isGenericParentTitle(parentEntry.rawTitle)))
    this.emit(child.parentSessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: resolvedToolCallId,
      ...(shouldSetTitle && { title: child.title }),
      content: [{ type: 'session', sessionId: child.childSessionId }]
    })
  }

  private handleMainLines(lines: readonly string[]): void {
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
      const type = nonEmptyString(parsed.type)
      if (!type) continue

      const subagentId = nonEmptyString(parsed.subagentId)
      if (!subagentId || !isSafeKimiAgentId(subagentId)) continue

      if (type === 'subagent.spawned') {
        const child = this.getOrCreateChild(subagentId)
        const parentAgentId = nonEmptyString(parsed.parentAgentId)
        if (
          parentAgentId &&
          parentAgentId !== 'main' &&
          parentAgentId !== subagentId &&
          isSafeKimiAgentId(parentAgentId)
        ) {
          child.parentSessionId = this.childSessionIdFor(parentAgentId)
        }
        const subagentName = nonEmptyString(parsed.subagentName)
        const model = nonEmptyString(parsed.model)
        const description = nonEmptyString(parsed.description)
        child.title = description ?? subagentName ?? subagentId
        const metaParts = [subagentName, model].filter(Boolean)
        child.descriptionMeta = metaParts.length > 0 ? metaParts.join(' · ') : undefined

        const rawParentToolCallId = nonEmptyString(parsed.parentToolCallId)
        if (rawParentToolCallId) child.rawParentToolCallId = rawParentToolCallId

        if (!child.completed) {
          this.announceChild(child, { state: 'running' })
        }

        if (rawParentToolCallId && !child.linkedParent) {
          const resolvedId =
            child.parentSessionId === this.rootSessionId
              ? (this.rawToAcpToolId.get(rawParentToolCallId) ??
                (this.parentTools.has(rawParentToolCallId) ? rawParentToolCallId : undefined))
              : rawParentToolCallId
          if (resolvedId) this.linkParentTool(child, resolvedId)
        }
        continue
      }

      if (type === 'subagent.started') {
        const child = this.getOrCreateChild(subagentId)
        if (!child.completed) {
          this.announceChild(child, { state: 'running' })
        }
        continue
      }

      if (type === 'subagent.completed') {
        const child = this.getOrCreateChild(subagentId)
        if (!child.announced) this.announceChild(child, { state: 'running' })
        const summary = nonEmptyString(parsed.resultSummary)
        if (summary && summary !== child.lastResultSummary) {
          child.lastResultSummary = summary
          this.emitSessionTextMessage(child.childSessionId, child.parentSessionId, summary)
        }
        const usageRecord = isPlainRecord(parsed.usage) ? parsed.usage : undefined
        const used =
          (usageRecord ? readKimiUsageUsed(usageRecord) : undefined) ??
          (typeof parsed.contextTokens === 'number' && parsed.contextTokens > 0
            ? Math.trunc(parsed.contextTokens)
            : undefined)
        if (used !== undefined) {
          this.emit(child.childSessionId, { sessionUpdate: 'usage_update', used, size: 0 })
        }
        this.completeChild(child, 'end_turn')
        continue
      }

      if (type === 'subagent.failed') {
        const child = this.getOrCreateChild(subagentId)
        if (!child.announced) this.announceChild(child, { state: 'running' })
        const errorText = nonEmptyString(parsed.error)
        if (errorText && errorText !== child.lastResultSummary) {
          child.lastResultSummary = errorText
          this.emitSessionTextMessage(child.childSessionId, child.parentSessionId, errorText)
        }
        this.completeChild(child, 'refusal')
        continue
      }

      if (type === 'subagent.cancelled' || type === 'subagent.suspended') {
        const child = this.getOrCreateChild(subagentId)
        if (!child.announced) this.announceChild(child, { state: 'running' })
        this.completeChild(child, 'cancelled')
      }
    }
  }

  private handleChildLines(agentId: string, lines: readonly string[]): void {
    if (!isSafeKimiAgentId(agentId)) return
    const child = this.getOrCreateChild(agentId)
    if (!child.announced) {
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
      const type = nonEmptyString(parsed.type)
      if (!type) continue

      if (type === 'turn.prompt') {
        const promptText = extractInputPromptText(parsed.input)
        if (promptText && !child.handoffSent) {
          child.handoffSent = true
          this.emitSessionTextMessage(child.parentSessionId, child.childSessionId, promptText)
        }
        continue
      }

      if (type === 'usage.record') {
        const usage = isPlainRecord(parsed.usage) ? readKimiUsageUsed(parsed.usage) : undefined
        if (usage !== undefined) {
          this.emit(child.childSessionId, { sessionUpdate: 'usage_update', used: usage, size: 0 })
        }
        continue
      }

      if (type === 'token_counting.measured') {
        if (typeof parsed.tokens === 'number' && parsed.tokens > 0) {
          this.emit(child.childSessionId, { sessionUpdate: 'usage_update', used: Math.trunc(parsed.tokens), size: 0 })
        }
        continue
      }

      if (type !== 'context.append_loop_event' || !isPlainRecord(parsed.event)) continue
      const ev = parsed.event
      const evType = nonEmptyString(ev.type)
      if (!evType) continue

      if (evType === 'content.part' && isPlainRecord(ev.part)) {
        const partType = nonEmptyString(ev.part.type)
        if (partType === 'think' && typeof ev.part.think === 'string' && ev.part.think.trim()) {
          this.emit(child.childSessionId, {
            sessionUpdate: 'agent_thought_chunk',
            messageId: `${child.subagentId}:thought:${++child.thoughtSeq}`,
            content: { type: 'text', text: ev.part.think }
          })
        } else if (partType === 'text' && typeof ev.part.text === 'string' && ev.part.text.trim()) {
          this.emit(child.childSessionId, {
            sessionUpdate: 'agent_message_chunk',
            messageId: `${child.subagentId}:msg:${++child.msgSeq}`,
            content: { type: 'text', text: ev.part.text }
          })
        }
        continue
      }

      if (evType === 'tool.call') {
        const name = nonEmptyString(ev.name) ?? 'Tool'
        const args = isPlainRecord(ev.args) ? ev.args : {}
        const toolCallId = nonEmptyString(ev.toolCallId) ?? `${child.subagentId}:tc:${++child.toolSeq}`
        child.pendingTools.push({ toolCallId })
        const locations = extractKimiToolLocations(args)
        this.emit(child.childSessionId, {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: formatKimiToolTitle(name, args),
          name,
          kind: mapKimiToolKind(name),
          status: 'in_progress',
          rawInput: args,
          ...(locations.length > 0 && { locations })
        })
        continue
      }

      if (evType === 'tool.result') {
        const rawId = nonEmptyString(ev.toolCallId)
        const matchIndex = rawId ? child.pendingTools.findIndex((item) => item.toolCallId === rawId) : 0
        const matched = matchIndex >= 0 ? child.pendingTools.splice(matchIndex, 1)[0] : undefined
        const toolCallId = matched?.toolCallId ?? rawId
        if (!toolCallId) continue
        const result = isPlainRecord(ev.result) ? ev.result : undefined
        const failed = result?.isError === true || Boolean(result?.error)
        const rawOutput = result ? (result.error ?? result.output ?? result) : ev.result
        this.emit(child.childSessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: failed ? 'failed' : 'completed',
          rawOutput
        })
      }
    }
  }

  private completeChild(child: ChildSubagentState, stopReason: 'end_turn' | 'refusal' | 'cancelled'): void {
    if (child.completed) return
    child.completed = true
    for (const pending of child.pendingTools.splice(0)) {
      this.emit(child.childSessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: pending.toolCallId,
        status: 'completed'
      })
    }
    this.announceChild(child, { state: 'idle', stopReason })
  }
}

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type {
  ContentBlock,
  PlanUpdateContent,
  PromptResponse,
  SessionUpdate,
  SubagentUpdate,
  ToolCallUpdate,
  UsageUpdate
} from '@agentclientprotocol/sdk'
import type { ProviderMetadata } from 'ai'

import {
  applyMessageParts,
  isLivePartInput,
  messageObservation,
  runtimeId,
  RuntimeMessageStream,
  ThreadFeed,
  type Completeness,
  type InputId,
  type ObservationPayload,
  type OperationResult,
  type RuntimeMessage,
  type RuntimePartEdit,
  type Thread,
  type ThreadContextUsage
} from '@cherrystudio/agent-runtime'
import { type CanonicalToolCall, stripCanonicalToolOutput } from '@cherrystudio/agent-runtime/tools'

import { updateAcpCompactionSummary } from './compactionSummary'
import type { AcpSessionControls } from './configuration'
import { unavailable } from './result'
import { previousAcpDiff, projectAcpToolCall, projectAcpToolInput, type AcpToolCallState } from './tools'
import type { AcpNativeMessage, AcpSessionState, AcpSubagentState } from './types'

type Chunk = Parameters<RuntimeMessageStream['append']>[0][number]
type ContentSource = {
  native: Omit<AcpNativeMessage, 'chunks'> & { chunks: AcpNativeMessage['chunks'][number][] }
  partCount: number
}
type MutableSessionMessage = {
  messageId: string
  senderSessionId?: string
  recipientSessionId?: string
  senderMessageId?: string
  recipientMessageId?: string
  content: ContentBlock[]
  _meta?: Record<string, unknown>
}
type MutableSubagentState = {
  sessionId: string
  parentSessionId?: string
  title?: string
  description?: string
  capabilities?: SubagentUpdate['capabilities']
  state?: SubagentUpdate['state']
  cwd?: string
  additionalDirectories?: string[]
  _meta?: Record<string, unknown>
  current?: { kind: string; id: string }
  readonly messages: Map<string, AcpNativeMessage & { chunks: AcpNativeMessage['chunks'][number][] }>
  readonly tools: Map<string, ToolCallUpdate>
  readonly plans: Map<string, PlanUpdateContent>
  readonly sessionMessages: Map<string, MutableSessionMessage>
  readonly metadata: Map<SessionUpdate['sessionUpdate'], SessionUpdate>
}

function applyPlanUpdate(
  plans: Map<string, PlanUpdateContent>,
  update: Extract<SessionUpdate, { sessionUpdate: 'plan_update' | 'plan_removed' }>
): void {
  if (update.sessionUpdate === 'plan_update') plans.set(update.plan.planId, update.plan)
  else plans.delete(update.planId)
}

function applySessionMessage(
  messages: Map<string, MutableSessionMessage>,
  update: Extract<SessionUpdate, { sessionUpdate: 'session_message' | 'session_message_chunk' }>
): void {
  let entry = messages.get(update.messageId)
  if (!entry) {
    entry = { messageId: update.messageId, content: [] }
    messages.set(update.messageId, entry)
  }
  if (update.sessionUpdate === 'session_message') {
    if (update.senderSessionId !== undefined) entry.senderSessionId = update.senderSessionId ?? undefined
    if (update.recipientSessionId !== undefined) entry.recipientSessionId = update.recipientSessionId ?? undefined
    if (update.senderMessageId !== undefined) entry.senderMessageId = update.senderMessageId ?? undefined
    if (update.recipientMessageId !== undefined) entry.recipientMessageId = update.recipientMessageId ?? undefined
    if (update.content !== undefined) entry.content = update.content ? [...update.content] : []
    if (update._meta !== undefined) entry._meta = update._meta ?? undefined
  } else {
    entry.content.push(update.content)
  }
}

function mergeDefinedFields<T extends Record<string, unknown>>(prev: T | undefined, patch: T): T {
  const next: Record<string, unknown> = { ...prev }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && value !== null) next[key] = value
  }
  return next as T
}

function withoutCanonicalStatus(canonical: CanonicalToolCall): CanonicalToolCall {
  if (!('status' in canonical) || canonical.status === undefined) return canonical
  const next = { ...canonical }
  delete next.status
  return next
}

export class Projection {
  readonly feed: ThreadFeed
  revision = 0
  publishing?: SessionUpdate
  private readonly epoch = randomUUID()
  private sequence = 0
  private current?: { kind: string; id: string }
  private readonly messages = new Map<string, ContentSource>()
  private readonly tools = new Map<string, MergedToolCall>()
  private readonly emittedToolInputs = new Map<
    string,
    { toolName: string; input: unknown; canonicalFingerprint: CanonicalToolCall }
  >()
  private readonly emittedToolOutputs = new Map<
    string,
    { status: 'completed'; output: unknown } | { status: 'failed'; errorText: string }
  >()
  private readonly plans = new Map<string, PlanUpdateContent>()
  private readonly subagents = new Map<string, MutableSubagentState>()
  private readonly sessionMessages = new Map<string, MutableSessionMessage>()
  private readonly metadata = new Map<SessionUpdate['sessionUpdate'], SessionUpdate>()
  private readonly streams = new Map<string, RuntimeMessageStream>()
  private activeMessages = new Set<string>()
  private usage?: { value: UsageUpdate; modelRevision: number }
  private turns: { inputId: InputId; response: PromptResponse }[] = []

  constructor(
    readonly sessionId: string,
    private readonly thread: Thread,
    private readonly controls: Pick<AcpSessionControls, 'snapshot' | 'standardModelId' | 'modelRevision'>,
    report: (error: unknown) => void
  ) {
    this.feed = new ThreadFeed({ type: 'snapshot', messages: [], inputs: [], activity: { state: 'unknown' } }, report)
  }

  state(): AcpSessionState {
    // oxlint-disable-next-line no-restricted-globals -- Detach native state for an explicit recovery snapshot.
    return structuredClone({
      configuration: this.controls.snapshot,
      turns: this.turns,
      messages: Array.from(this.messages.values(), (source) => source.native),
      tools: [...this.tools.values()],
      metadata: [...this.metadata.values()],
      plans: [...this.plans.values()],
      subagents: Array.from(
        this.subagents.values(),
        (child): AcpSubagentState => ({
          sessionId: child.sessionId,
          ...(child.parentSessionId !== undefined && { parentSessionId: child.parentSessionId }),
          ...(child.title !== undefined && { title: child.title }),
          ...(child.description !== undefined && { description: child.description }),
          ...(child.capabilities !== undefined && { capabilities: child.capabilities }),
          ...(child.state !== undefined && { state: child.state }),
          ...(child.cwd !== undefined && { cwd: child.cwd }),
          ...(child.additionalDirectories !== undefined && { additionalDirectories: child.additionalDirectories }),
          ...(child._meta !== undefined && { _meta: child._meta }),
          messages: [...child.messages.values()],
          tools: [...child.tools.values()],
          plans: [...child.plans.values()],
          sessionMessages: [...child.sessionMessages.values()],
          metadata: [...child.metadata.values()]
        })
      ),
      sessionMessages: [...this.sessionMessages.values()]
    })
  }

  publishConfiguration(): void {
    this.publish({ ...this.feed.snapshot, contextUsage: this.contextUsage() })
  }

  contextUsage(): OperationResult<ThreadContextUsage> {
    const model = this.controls.standardModelId
    const usage = this.usage
    if (!usage || !model || usage.modelRevision !== this.controls.modelRevision)
      return unavailable('contextUsage', 'missing-native-context-or-model')
    if (usage.value.size <= 0) return unavailable('contextUsage', 'invalid-native-context')
    return {
      status: 'confirmed',
      value: {
        model,
        revision: String(this.revision),
        contextWindow: usage.value.size,
        used: { tokens: usage.value.used, precision: 'reported' },
        basis: 'current-context'
      }
    }
  }

  publish(event: ObservationPayload): void {
    this.revision++
    if (isLivePartInput(event)) this.feed.publishPart(event)
    else this.feed.publish(event)
  }

  private observeMessage(message: RuntimeMessage): ObservationPayload {
    return messageObservation(
      { session: this.thread, id: runtimeId(message.id) },
      this.feed.message(message.id),
      message
    )
  }

  rememberPrompt(inputId: InputId, response: PromptResponse): void {
    // oxlint-disable-next-line no-restricted-globals -- Own one completed prompt response before retaining it in ACP recovery state.
    this.turns.push(structuredClone({ inputId, response }))
  }

  boundary(): void {
    this.current = undefined
  }

  async finish(completeness: Completeness): Promise<void> {
    for (const id of this.activeMessages) {
      const stream = this.streams.get(id)
      if (stream) {
        this.publish(this.observeMessage(await stream.append([], completeness)))
        continue
      }
      const message = this.feed.message(id)!
      const last = message.parts.at(-1)
      const finished =
        (last?.type === 'text' || last?.type === 'reasoning') && last.state === 'streaming'
          ? applyMessageParts(message, [{ type: 'finish', part: message.parts.length - 1 }])!
          : message
      this.publish({ type: 'message.reconcile', message: { ...finished, metadata: { completeness } } })
    }
    this.activeMessages.clear()
    this.boundary()
  }

  private ensureSubagent(sessionId: string): MutableSubagentState {
    let child = this.subagents.get(sessionId)
    if (!child) {
      child = {
        sessionId,
        messages: new Map(),
        tools: new Map(),
        plans: new Map(),
        sessionMessages: new Map(),
        metadata: new Map()
      }
      this.subagents.set(sessionId, child)
    }
    return child
  }

  private mergeSubagent(update: SubagentUpdate, parentSessionId: string): ObservationPayload {
    const child = this.ensureSubagent(update.sessionId)
    child.parentSessionId = parentSessionId
    if (update.title !== undefined) child.title = update.title ?? undefined
    if (update.description !== undefined) child.description = update.description ?? undefined
    if (update.capabilities !== undefined) child.capabilities = update.capabilities ?? undefined
    if (update.state !== undefined) child.state = update.state ?? undefined
    if (update.cwd !== undefined) child.cwd = update.cwd ?? undefined
    if (update.additionalDirectories !== undefined)
      child.additionalDirectories = update.additionalDirectories ? [...update.additionalDirectories] : undefined
    if (update._meta !== undefined) child._meta = update._meta ?? undefined
    return {
      type: 'subagent.upsert',
      subagent: {
        id: runtimeId<'subagent'>(update.sessionId),
        parent: this.thread,
        child: { backendId: this.thread.backendId, id: runtimeId<'thread'>(update.sessionId) }
      }
    }
  }

  private updateChild(childSessionId: string, update: SessionUpdate): ObservationPayload | undefined {
    const child = this.ensureSubagent(childSessionId)
    if (
      update.sessionUpdate === 'agent_message_chunk' ||
      update.sessionUpdate === 'agent_thought_chunk' ||
      update.sessionUpdate === 'user_message_chunk'
    ) {
      const kind = update.sessionUpdate
      const nativeId = update.messageId ?? undefined
      const id =
        nativeId !== undefined
          ? JSON.stringify([childSessionId, kind, nativeId])
          : child.current?.kind === kind
            ? child.current.id
            : `${this.epoch}:${++this.sequence}`
      child.current = { kind, id }
      let source = child.messages.get(id)
      if (!source) {
        source = { id, kind, nativeId, chunks: [] }
        child.messages.set(id, source)
      }
      source.chunks.push(update)
      return undefined
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      child.current = undefined
      child.tools.set(update.toolCallId, mergeDefinedFields(child.tools.get(update.toolCallId), update))
      return undefined
    }
    if (update.sessionUpdate === 'plan_update' || update.sessionUpdate === 'plan_removed') {
      applyPlanUpdate(child.plans, update)
      return undefined
    }
    if (update.sessionUpdate === 'subagent_update') {
      return this.mergeSubagent(update, childSessionId)
    }
    if (update.sessionUpdate === 'session_message' || update.sessionUpdate === 'session_message_chunk') {
      applySessionMessage(child.sessionMessages, update)
      return undefined
    }
    child.metadata.set(update.sessionUpdate, update)
    return undefined
  }

  async update(update: SessionUpdate, sessionId = this.sessionId): Promise<void> {
    let event: ObservationPayload | undefined
    if (sessionId !== this.sessionId) {
      event = this.updateChild(sessionId, update)
    } else if (
      update.sessionUpdate === 'agent_message_chunk' ||
      update.sessionUpdate === 'agent_thought_chunk' ||
      update.sessionUpdate === 'user_message_chunk'
    ) {
      const kind = update.sessionUpdate
      const nativeId = update.messageId ?? undefined
      const id =
        nativeId !== undefined
          ? JSON.stringify([this.sessionId, kind, nativeId])
          : this.current?.kind === kind
            ? this.current.id
            : `${this.epoch}:${++this.sequence}`
      this.current = { kind, id }
      let source = this.messages.get(id)
      if (!source) {
        source = { native: { id, kind, nativeId, chunks: [] }, partCount: 0 }
        this.messages.set(id, source)
      }
      source.native.chunks.push(update)
      event = this.contentEvent(source, update.content)
      this.activeMessages.add(id)
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const tool = mergeToolCall(this.tools.get(update.toolCallId), update)
      this.tools.set(update.toolCallId, tool)
      this.current = undefined
      const id = JSON.stringify([this.sessionId, 'tool', update.toolCallId])
      this.activeMessages.add(id)
      const toolName = tool.name ?? tool.title ?? 'ACP tool'
      const input = tool.rawInput ?? {}
      const acpState: AcpToolCallState = {
        title: tool.title ?? toolName,
        ...(tool.name && { name: tool.name }),
        ...(tool.kind !== undefined && { kind: tool.kind }),
        ...(tool.status !== undefined && { status: tool.status }),
        ...(tool.locations && { locations: tool.locations }),
        ...(tool.content && { content: tool.content }),
        ...(tool.previousDiff && { previousDiff: tool.previousDiff }),
        ...(tool.rawInput !== undefined && { rawInput: tool.rawInput }),
        ...(tool.rawOutput !== undefined && { rawOutput: tool.rawOutput }),
        ...(tool._meta && { _meta: tool._meta })
      }
      const previousInput = this.emittedToolInputs.get(update.toolCallId)
      const previousOutput = this.emittedToolOutputs.get(update.toolCallId)
      const alreadyTerminal = previousOutput !== undefined
      const inputCanonicalTool = stripCanonicalToolOutput(projectAcpToolInput(acpState))
      const canonicalFingerprint = withoutCanonicalStatus(inputCanonicalTool)
      const inputChanged =
        !previousInput ||
        previousInput.toolName !== toolName ||
        !isDeepStrictEqual(previousInput.input, input) ||
        (!alreadyTerminal && !isDeepStrictEqual(previousInput.canonicalFingerprint, canonicalFingerprint))
      const chunks: Chunk[] = []
      if (inputChanged) {
        this.emittedToolInputs.set(update.toolCallId, { toolName, input, canonicalFingerprint })
        chunks.push({
          type: 'tool-input-available',
          toolCallId: update.toolCallId,
          toolName,
          input,
          dynamic: true,
          providerMetadata: { cherry: { canonicalTool: inputCanonicalTool } } as ProviderMetadata
        })
      }
      if (tool.status === 'completed') {
        const output =
          tool.rawOutput != null && tool.content?.length
            ? { rawOutput: tool.rawOutput, content: tool.content }
            : (tool.rawOutput ?? tool.content ?? null)
        const terminal = { status: 'completed' as const, output }
        if (inputChanged || !isDeepStrictEqual(previousOutput, terminal)) {
          const canonicalTool = stripCanonicalToolOutput(projectAcpToolCall(acpState, output))
          this.emittedToolOutputs.set(update.toolCallId, terminal)
          chunks.push({
            type: 'tool-output-available',
            toolCallId: update.toolCallId,
            output,
            dynamic: true,
            providerMetadata: { cherry: { canonicalTool } } as ProviderMetadata
          })
        }
      }
      if (tool.status === 'failed') {
        const errorText =
          typeof tool.rawOutput === 'string'
            ? tool.rawOutput
            : JSON.stringify(tool.rawOutput ?? tool.content ?? tool.title ?? 'Tool failed')
        const terminal = { status: 'failed' as const, errorText }
        if (inputChanged || !isDeepStrictEqual(previousOutput, terminal)) {
          this.emittedToolOutputs.set(update.toolCallId, terminal)
          chunks.push({
            type: 'tool-output-error',
            toolCallId: update.toolCallId,
            errorText,
            dynamic: true
          })
        }
      }
      if (chunks.length > 0) {
        let stream = this.streams.get(id)
        if (!stream) this.streams.set(id, (stream = new RuntimeMessageStream(id)))
        event = this.observeMessage(await stream.append(chunks, 'partial'))
      }
    } else if (update.sessionUpdate === 'plan_update' || update.sessionUpdate === 'plan_removed') {
      applyPlanUpdate(this.plans, update)
    } else if (update.sessionUpdate === 'subagent_update') {
      event = this.mergeSubagent(update, this.sessionId)
    } else if (update.sessionUpdate === 'session_message' || update.sessionUpdate === 'session_message_chunk') {
      applySessionMessage(this.sessionMessages, update)
    } else {
      if (update.sessionUpdate === 'compaction_summary_chunk') {
        const prev = this.metadata.get('compaction_summary_chunk')
        const mergedSummary = updateAcpCompactionSummary(
          prev?.sessionUpdate === 'compaction_summary_chunk' &&
            prev.compactionId === update.compactionId &&
            prev.content.type === 'text'
            ? prev.content.text
            : undefined,
          update
        )
        this.metadata.set(
          update.sessionUpdate,
          mergedSummary !== undefined && update.content.type === 'text'
            ? { ...update, content: { ...update.content, text: mergedSummary } }
            : update
        )
      } else {
        this.metadata.set(update.sessionUpdate, update)
      }
      if (
        update.sessionUpdate === 'usage_update' &&
        (update.size > 0 ||
          !this.usage ||
          this.usage.modelRevision !== this.controls.modelRevision ||
          this.usage.value.size <= 0)
      ) {
        this.usage = { value: update, modelRevision: this.controls.modelRevision }
      }
      if (update.sessionUpdate === 'usage_update' || update.sessionUpdate === 'config_option_update')
        event = { ...this.feed.snapshot, contextUsage: this.contextUsage() }
    }
    this.publishing = update
    try {
      // Snapshot ticks keep native-only updates on the same bounded observation queue.
      this.publish(event ?? this.feed.snapshot)
    } finally {
      this.publishing = undefined
    }
  }

  private contentEvent(source: ContentSource, content: ContentBlock): ObservationPayload {
    const { id, kind } = source.native
    const user = kind === 'user_message_chunk'
    const type = kind === 'agent_thought_chunk' ? 'reasoning' : 'text'
    const lastIndex = source.partCount - 1
    const last = this.feed.part(id, lastIndex)
    const changes: RuntimePartEdit[] = []
    if (content.type === 'text') {
      const continuing = last?.type === type && (user || last.state === 'streaming')
      const part = continuing ? lastIndex : source.partCount++
      if (!continuing) changes.push({ type: 'open', kind: type, part })
      if (user) changes.push({ type: 'correct', kind: type, part, text: (continuing ? last.text : '') + content.text })
      else if (content.text) changes.push({ type: 'append', part, text: content.text })
    } else {
      if (!user && last?.type === type && last.state === 'streaming') changes.push({ type: 'finish', part: lastIndex })
      const projected = nonTextPart(content)
      if (projected) changes.push({ type: 'put', part: source.partCount++, value: projected })
    }
    if (this.activeMessages.has(id))
      return { type: 'message.parts', ref: { session: this.thread, id: runtimeId(id) }, changes }

    const before = this.feed.message(id) ?? { id, role: user ? 'user' : 'assistant', parts: [] }
    const message = applyMessageParts(before, changes)!
    return {
      type: 'message.reconcile',
      message: { ...message, metadata: user && before.metadata ? before.metadata : { completeness: 'partial' } }
    }
  }

  clearHistoricalSubagentState(): void {
    for (const child of this.subagents.values()) child.state = undefined
  }

  async close(): Promise<void> {
    await Promise.all(Array.from(this.streams.values(), (stream) => stream.close()))
  }
}

type MergedToolCall = ToolCallUpdate & Pick<AcpToolCallState, 'previousDiff'>

function mergeToolCall(
  previous: MergedToolCall | undefined,
  update: SessionUpdate & { toolCallId: string }
): MergedToolCall {
  const next: Record<string, unknown> = { ...previous }
  for (const [key, value] of Object.entries(update)) {
    if (value !== undefined && value !== null) next[key] = value
  }
  if ('content' in update && Array.isArray(update.content) && previous?.content?.some((item) => item.type === 'diff'))
    next.previousDiff = previousAcpDiff(previous.content)
  return next as MergedToolCall
}

function resourceFilename(uri: string): string | undefined {
  try {
    const segment = new URL(uri).pathname.split('/').filter(Boolean).at(-1)
    return segment ? decodeURIComponent(segment) : uri || undefined
  } catch {
    return uri || undefined
  }
}

function nonTextPart(
  content: Exclude<ContentBlock, { type: 'text' }>
): Extract<RuntimeMessage['parts'][number], { type: 'file' | 'source-url' }> {
  switch (content.type) {
    case 'image':
    case 'audio':
      return { type: 'file', mediaType: content.mimeType, url: `data:${content.mimeType};base64,${content.data}` }
    case 'resource_link': {
      const metadata = {
        ...(content.name && { name: content.name }),
        ...(content.description && { description: content.description }),
        ...(content.mimeType && { mimeType: content.mimeType })
      }
      return {
        type: 'source-url',
        sourceId: content.uri,
        url: content.uri,
        title: content.title ?? content.name,
        ...(Object.keys(metadata).length > 0 && { providerMetadata: { acp: metadata } })
      }
    }
    case 'resource': {
      const { resource } = content
      const filename = resourceFilename(resource.uri)
      const providerMetadata = { acp: { uri: resource.uri } }
      if ('blob' in resource) {
        const mediaType = resource.mimeType ?? 'application/octet-stream'
        return {
          type: 'file',
          mediaType,
          ...(filename && { filename }),
          url: `data:${mediaType};base64,${resource.blob}`,
          providerMetadata
        }
      }
      const mediaType = resource.mimeType ?? 'text/plain'
      return {
        type: 'file',
        mediaType,
        ...(filename && { filename }),
        url: `data:${mediaType};base64,${Buffer.from(resource.text, 'utf8').toString('base64')}`,
        providerMetadata
      }
    }
    default:
      return content satisfies never
  }
}

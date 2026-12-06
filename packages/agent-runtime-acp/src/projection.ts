import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type { ContentBlock, PromptResponse, SessionUpdate, ToolCallUpdate, UsageUpdate } from '@agentclientprotocol/sdk'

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

import { updateAcpCompactionSummary } from './compactionSummary'
import type { AcpSessionControls } from './configuration'
import { unavailable } from './result'
import type { AcpNativeMessage, AcpSessionState } from './types'

type Chunk = Parameters<RuntimeMessageStream['append']>[0][number]
type ContentSource = {
  native: Omit<AcpNativeMessage, 'chunks'> & { chunks: AcpNativeMessage['chunks'][number][] }
  partCount: number
}

export class Projection {
  readonly feed: ThreadFeed
  revision = 0
  publishing?: SessionUpdate
  private readonly epoch = randomUUID()
  private sequence = 0
  private current?: { kind: string; id: string }
  private readonly messages = new Map<string, ContentSource>()
  private readonly tools = new Map<string, ToolCallUpdate>()
  private readonly emittedToolInputs = new Map<string, { toolName: string; input: unknown }>()
  private readonly emittedToolOutputs = new Map<
    string,
    { status: 'completed'; output: unknown } | { status: 'failed'; errorText: string }
  >()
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
      metadata: [...this.metadata.values()]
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

  async update(update: SessionUpdate): Promise<void> {
    let event: ObservationPayload | undefined
    if (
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
      const previousInput = this.emittedToolInputs.get(update.toolCallId)
      const previousOutput = this.emittedToolOutputs.get(update.toolCallId)
      const inputChanged =
        !previousInput || previousInput.toolName !== toolName || !isDeepStrictEqual(previousInput.input, input)
      const chunks: Chunk[] = []
      if (inputChanged) {
        this.emittedToolInputs.set(update.toolCallId, { toolName, input })
        chunks.push({
          type: 'tool-input-available',
          toolCallId: update.toolCallId,
          toolName,
          input,
          dynamic: true
        })
      }
      if (tool.status === 'completed') {
        const output =
          tool.rawOutput != null && tool.content?.length
            ? { rawOutput: tool.rawOutput, content: tool.content }
            : (tool.rawOutput ?? tool.content ?? null)
        const terminal = { status: 'completed' as const, output }
        if (inputChanged || !isDeepStrictEqual(previousOutput, terminal)) {
          this.emittedToolOutputs.set(update.toolCallId, terminal)
          chunks.push({
            type: 'tool-output-available',
            toolCallId: update.toolCallId,
            output,
            dynamic: true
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
      if (update.sessionUpdate === 'usage_update')
        this.usage = { value: update, modelRevision: this.controls.modelRevision }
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

  async close(): Promise<void> {
    await Promise.all(Array.from(this.streams.values(), (stream) => stream.close()))
  }
}

function mergeToolCall(
  previous: ToolCallUpdate | undefined,
  update: SessionUpdate & { toolCallId: string }
): ToolCallUpdate {
  const next: Record<string, unknown> = { ...previous }
  for (const [key, value] of Object.entries(update)) {
    if (value !== undefined && value !== null) next[key] = value
  }
  return next as ToolCallUpdate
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

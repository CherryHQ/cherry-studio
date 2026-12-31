import { copyJson, isJsonValue } from '@earendil-works/chord/json'
import { utf8ByteLength } from '@earendil-works/chord/output'
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai'
import {
  AssistantEntry,
  ToolResultEntry,
  UserEntry,
  type EntryRecord,
  type LiveState,
  type ToolSlot
} from '@earendil-works/pi-durable'

import { immutable, projectNestedTool, snapshotToolPart, type RuntimeMessage } from '@cherrystudio/agent-runtime'

import { ENTRY_KINDS } from './behavior/core/facts'
import { productInputId } from './inputLookup'
import { hasOversizedPatchLine } from './tools'

const MAX_EDIT_PATCH_BYTES = 256 * 1024

function sanitizeEditToolDetails(details: ToolResultMessage['details']): ToolResultMessage['details'] {
  if (!details || typeof details !== 'object' || !('patch' in details || 'diff' in details)) return details
  const { diff, patch, firstChangedLine } = details
  const text = typeof patch === 'string' ? patch : diff
  if (typeof text !== 'string') return details
  const bytes = utf8ByteLength(text)
  if (bytes > MAX_EDIT_PATCH_BYTES || hasOversizedPatchLine(text)) {
    return {
      diffTruncated: true,
      diffTruncatedReason: bytes > MAX_EDIT_PATCH_BYTES ? 'total_size' : 'line_length',
      diffSummary: `[Diff omitted: ${bytes} bytes]`,
      ...(typeof patch === 'string' ? { originalPatchBytes: bytes } : { originalDiffBytes: bytes }),
      ...(typeof firstChangedLine === 'number' && { firstChangedLine })
    }
  }
  if (typeof patch !== 'string' || typeof diff !== 'string') return details
  const rest = { ...details }
  delete rest.diff
  return rest
}

type ToolPart = Extract<RuntimeMessage['parts'][number], { type: 'dynamic-tool' }>
type AvailableTool = Extract<ToolPart, { state: 'output-available' }>
type CompletedTool = (AvailableTool & { preliminary: false }) | Extract<ToolPart, { state: 'output-error' }>
type NativePart = Exclude<(UserMessage | AssistantMessage)['content'], string>[number]
type ToolLocation = { message: number; index: number }

/** Stable committed identities; consumers never decode native entry IDs from these keys. */
export const entryMessageId = (entry: EntryRecord, index: number): string => `entry:${entry.id}:${index}`

export function messagePart(part: NativePart, state: 'streaming' | 'done'): RuntimeMessage['parts'][number] {
  switch (part.type) {
    case 'text':
      return {
        type: 'text',
        text: part.text,
        state,
        ...(part.textSignature && { providerMetadata: { pi: { textSignature: part.textSignature } } })
      }
    case 'thinking':
      return {
        type: 'reasoning',
        text: part.thinking,
        state,
        ...(part.thinkingSignature && { providerMetadata: { pi: { thinkingSignature: part.thinkingSignature } } })
      }
    case 'image':
      return { type: 'file', mediaType: part.mimeType, url: `data:${part.mimeType};base64,${part.data}` }
    case 'toolCall':
      return {
        type: 'dynamic-tool',
        toolCallId: part.id,
        toolName: part.name,
        state: state === 'done' ? 'input-available' : 'input-streaming',
        input: part.arguments
      }
  }
}

type AssistantAuxiliarySource =
  | { sourceType: 'url'; id: string; url: string; title?: string }
  | { sourceType: 'document'; id: string; mediaType: string; title: string; filename?: string }

type AssistantAuxiliaryFile = {
  mediaType: string
  base64: string
}

type AssistantWithAuxiliary = AssistantMessage & {
  cherrySources?: AssistantAuxiliarySource[]
  cherryFiles?: AssistantAuxiliaryFile[]
}

function auxiliaryParts(
  message?: Pick<AssistantWithAuxiliary, 'cherrySources' | 'cherryFiles'>
): RuntimeMessage['parts'] {
  if (!message) return []
  const parts: RuntimeMessage['parts'] = []
  for (const source of message.cherrySources ?? []) {
    if (source.sourceType === 'url') {
      parts.push({
        type: 'source-url',
        sourceId: source.id,
        url: source.url,
        ...(source.title !== undefined && { title: source.title })
      })
    } else {
      parts.push({
        type: 'source-document',
        sourceId: source.id,
        mediaType: source.mediaType,
        title: source.title,
        ...(source.filename !== undefined && { filename: source.filename })
      })
    }
  }
  for (const file of message.cherryFiles ?? []) {
    parts.push({
      type: 'file',
      mediaType: file.mediaType,
      url: `data:${file.mediaType};base64,${file.base64}`
    })
  }
  return parts
}

export function previewMessage(
  id: string,
  content: AssistantMessage['content'],
  auxiliary?: Pick<AssistantWithAuxiliary, 'cherrySources' | 'cherryFiles'>
): RuntimeMessage {
  return {
    id,
    role: 'assistant',
    metadata: { completeness: 'partial' },
    parts: [...content.map((part) => messagePart(part, 'streaming')), ...auxiliaryParts(auxiliary)]
  }
}

export class ContentProjection {
  private sealedLength: number
  private readonly edited: number[] = []

  private constructor(
    private readonly messages: RuntimeMessage[],
    private readonly calls = new Map<string, ToolLocation>()
  ) {
    this.sealedLength = messages.length
  }

  static empty(): ContentProjection {
    return new ContentProjection([])
  }

  forkArchive(): ContentProjection {
    return new ContentProjection(this.seal().slice(), new Map(this.calls))
  }

  seal(): readonly RuntimeMessage[] {
    for (const index of this.edited) this.messages[index] = immutable(this.messages[index])
    this.edited.length = 0
    for (; this.sealedLength < this.messages.length; this.sealedLength++)
      this.messages[this.sealedLength] = immutable(this.messages[this.sealedLength])
    return this.messages
  }

  entry(entry: EntryRecord, responseIds?: Map<string, string>): void {
    if (!entry.model || !isProjectedEntry(entry)) return
    for (const [index, message] of entry.model.entries()) {
      if (message.role === 'system') continue
      if (message.role === 'toolResult') {
        this.result(message, entry.byTaskId)
        continue
      }
      const id = entryMessageId(entry, index)
      const metadata: NonNullable<RuntimeMessage['metadata']> = { completeness: 'complete' }
      if (message.role === 'user') {
        const inputId = productInputId(entry.data)
        if (inputId) metadata.inputId = inputId
      } else {
        if (responseIds && message.responseId) responseIds.set(message.responseId, id)
        if (message.stopReason === 'error')
          metadata.error = {
            operation: 'input',
            code: 'model-error',
            message: message.errorMessage ?? 'Durable response ended: error'
          }
      }
      this.append(message, id, metadata)
    }
  }

  private append(
    message: UserMessage | AssistantMessage,
    id: string,
    metadata: NonNullable<RuntimeMessage['metadata']>
  ): void {
    const owner = this.messages.length
    const state = metadata.completeness === 'partial' ? 'streaming' : 'done'
    const parts: RuntimeMessage['parts'] =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content, state }]
        : [
            ...message.content.map((part, index) => {
              if (part.type === 'toolCall') this.calls.set(part.id, { message: owner, index })
              return messagePart(part, state)
            }),
            ...(message.role === 'assistant' ? auxiliaryParts(message as AssistantWithAuxiliary) : [])
          ]
    this.messages.push({ id, role: message.role, metadata, parts })
  }

  private write(index: number): RuntimeMessage {
    const message = this.messages[index]
    if (!Object.isFrozen(message)) return message
    const copy = { ...message, parts: message.parts.slice() }
    this.messages[index] = copy
    this.edited.push(index)
    return copy
  }

  private putNested(owner: number, part: ToolPart, existing: ToolLocation | undefined): void {
    const message = this.write(owner)
    if (existing?.message === owner) {
      message.parts[existing.index] = part
      return
    }
    this.calls.set(part.toolCallId, { message: owner, index: message.parts.length })
    message.parts.push(part)
  }

  tool(callId: string): (ToolLocation & { id: string; part: ToolPart }) | undefined {
    const owner = this.calls.get(callId)
    if (!owner) return
    const message = this.messages[owner.message]
    const part = message.parts[owner.index]
    if (part.type === 'dynamic-tool') return { ...owner, id: message.id, part }
  }

  result(
    result: ToolResultMessage,
    taskId?: ToolSlot['taskId']
  ): { id: string; index: number; part: CompletedTool } | undefined {
    const tool = this.tool(result.toolCallId)
    if (!tool) return
    const details =
      tool.part.toolName === 'edit' || result.toolName === 'edit'
        ? sanitizeEditToolDetails(result.details)
        : result.details
    const output = immutable({
      content: result.content,
      ...(result.nestedCalls && { nestedCalls: result.nestedCalls }),
      ...(details !== undefined && { details }),
      isError: result.isError
    })
    for (const record of output.nestedCalls?.calls ?? [])
      this.putNested(tool.message, projectNestedTool(record, providerResult), this.calls.get(record.id))
    const part = completedToolOutput(withTask(tool.part, taskId), output)
    this.write(tool.message).parts[tool.index] = part
    return { id: tool.id, index: tool.index, part }
  }

  liveMessages(live: LiveState | undefined, previewId: string | undefined): readonly RuntimeMessage[] {
    const messages = this.seal()
    const assistant = live?.generation?.message
    if (
      !live?.tools?.some((slot) => isLiveShell(slot) || hasToolProgress(slot) || slot.nestedCalls?.calls.length) &&
      !live?.nestedTools?.some((slot) => !slot.summary)
    )
      return assistant && previewId
        ? [...messages, previewMessage(previewId, assistant.content, assistant as AssistantWithAuxiliary)]
        : messages
    const draft = new ContentProjection(messages.slice())
    if (assistant && previewId) draft.append(assistant, previewId, { completeness: 'partial' })
    const location = (id: string) => draft.calls.get(id) ?? this.calls.get(id)
    const nested = (parentId: string, part: ToolPart) => {
      const parent = location(parentId)
      if (parent) draft.putNested(parent.message, part, location(part.toolCallId))
    }
    const progress = (id: string, text: string) => {
      const owner = location(id)
      if (!owner) return
      const part = draft.messages[owner.message].parts[owner.index]
      if (part.type === 'dynamic-tool') draft.write(owner.message).parts[owner.index] = previewToolOutput(part, text)
    }
    for (const slot of live.tools ?? []) {
      if (isLiveShell(slot)) {
        const owner = location(slot.callId)
        if (owner) {
          const part = draft.messages[owner.message].parts[owner.index]
          if (part.type === 'dynamic-tool') draft.write(owner.message).parts[owner.index] = withTask(part, slot.taskId)
        }
      }
      if (hasToolProgress(slot)) progress(slot.callId, slot.output)
    }
    for (const slot of live.tools ?? [])
      for (const record of slot.nestedCalls?.calls ?? []) nested(slot.callId, projectNestedTool(record, providerResult))
    for (const slot of live.nestedTools ?? []) {
      if (slot.summary) continue
      nested(
        slot.parentCallId,
        withTask(
          {
            type: 'dynamic-tool',
            toolName: slot.name,
            toolCallId: slot.callId,
            state: 'input-available',
            input: slot.arguments,
            callProviderMetadata: { pi: { parentToolCallId: slot.parentCallId, nested: true } }
          },
          slot.taskId
        )
      )
      if (slot.output !== undefined) progress(slot.callId, slot.output)
      for (const child of slot.nestedCalls?.calls ?? []) nested(slot.callId, projectNestedTool(child, providerResult))
    }
    return draft.seal()
  }
}

function isProjectedEntry(entry: EntryRecord): boolean {
  return (
    UserEntry.is(entry) ||
    AssistantEntry.is(entry) ||
    ToolResultEntry.is(entry) ||
    entry.kind === 'cherry.user-input' ||
    entry.kind === ENTRY_KINDS.subagentMessage
  )
}

function isLiveShell(slot: ToolSlot) {
  return (slot.name === 'bash' || slot.name === 'powershell') && slot.taskId !== undefined && slot.entry === undefined
}

export function withTask(part: ToolPart, taskId: ToolSlot['taskId']): ToolPart {
  if ((part.toolName !== 'bash' && part.toolName !== 'powershell') || taskId === undefined) return part
  return {
    ...part,
    callProviderMetadata: {
      ...part.callProviderMetadata,
      pi: { ...part.callProviderMetadata?.pi, toolTaskId: String(taskId) }
    }
  }
}

function hasToolProgress(slot: ToolSlot): slot is ToolSlot & { output: string } {
  return slot.output !== undefined && slot.taskId !== undefined && slot.entry === undefined
}

function toolCallFields({ toolCallId, toolName, input, callProviderMetadata }: ToolPart) {
  return { type: 'dynamic-tool' as const, toolCallId, toolName, input, callProviderMetadata }
}

export function previewToolOutput(part: ToolPart, text: string): AvailableTool & { preliminary: true } {
  return snapshotToolPart({
    ...toolCallFields(part),
    state: 'output-available' as const,
    output: { content: [{ type: 'text', text }] },
    preliminary: true
  })
}

function providerResult(value: unknown) {
  return isJsonValue(value) ? value : copyJson(value, { omitUndefinedProperties: true })
}

function completedToolOutput(
  part: ToolPart,
  output: Pick<ToolResultMessage, 'content' | 'nestedCalls' | 'details' | 'isError'>
): CompletedTool {
  const call = toolCallFields(part)
  if (!output.isError)
    return snapshotToolPart({ ...call, state: 'output-available' as const, output, preliminary: false })
  const text: string[] = []
  for (const block of output.content) if (block.type === 'text') text.push(block.text)
  return snapshotToolPart({
    ...call,
    state: 'output-error' as const,
    errorText: text.join('\n'),
    resultProviderMetadata: {
      pi: { result: providerResult(output) }
    }
  })
}

import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import * as z from 'zod'

import {
  type AcpToolCallContent,
  type AcpToolCallState,
  projectAcpToolCall
} from '@cherrystudio/agent-runtime-acp/tools'
import { projectClaudeToolCall } from '@cherrystudio/agent-runtime-claude-code/tools'
import { projectCodexToolCall } from '@cherrystudio/agent-runtime-codex/tools'
import { type CursorToolCall, projectCursorToolCall } from '@cherrystudio/agent-runtime-cursor/tools'
import { projectPiToolCall } from '@cherrystudio/agent-runtime-pi-durable/tools'
import {
  CanonicalToolCallSchema,
  type CanonicalToolCall,
  stripCanonicalToolOutput,
  ToolApprovalOptionSchema,
  type ToolApprovalPrompt
} from '@cherrystudio/agent-runtime/tools'
import { projectBuiltinToolCall } from '@main/utils/builtinToolAdapter'
import { projectContentBlocksToStandardParts, projectContentBlockToStandardPart } from '@shared/ai/contentBlocks'
import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { CherrySubagentMessageMeta } from '@shared/data/types/uiParts'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

const RECOGNIZED_ACP_TOOL_KINDS = new Set<NonNullable<AcpToolCallState['kind']>>([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other'
])

const LEGACY_EXTERNAL_TOOL_KEYS = ['externalTool', 'localAcpTool'] as const
type LegacyExternalToolKey = (typeof LEGACY_EXTERNAL_TOOL_KEYS)[number]

// Historical SQLite persistence compatibility for `externalTool` (PR #26669) & `localAcpTool` (v2.2.5–v2.2.6).
const LegacyExternalToolSchema = z.object({
  turnEnded: z.boolean().optional(),
  title: z.string(),
  name: z.string().optional(),
  kind: z.string().optional(),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed']).optional(),
  locations: z.array(z.object({ path: z.string(), line: z.number().nullish() })).optional(),
  content: z.array(z.unknown()).optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  resultField: z.enum(['content', 'rawOutput']).optional(),
  diffPaths: z.array(z.string()).optional(),
  terminals: z.record(z.string(), z.string()).optional(),
  terminalDetails: z
    .record(
      z.string(),
      z.object({
        truncated: z.boolean(),
        exitCode: z.number().optional(),
        signal: z.string().optional()
      })
    )
    .optional()
})

const LegacyApprovalOptionsSchema = z.object({
  localPermissionOptions: z.array(ToolApprovalOptionSchema)
})

type LegacyAcpToolState = AcpToolCallState & { resultField?: 'content' | 'rawOutput' }

function normalizeAcpToolKind(kind: string | undefined): AcpToolCallState['kind'] {
  return kind && RECOGNIZED_ACP_TOOL_KINDS.has(kind as NonNullable<AcpToolCallState['kind']>)
    ? (kind as NonNullable<AcpToolCallState['kind']>)
    : undefined
}

function readLegacyExternalToolState(
  name: string | undefined,
  input: unknown
): { state: LegacyAcpToolState; envelopeKey?: LegacyExternalToolKey } | undefined {
  if (!isPlainRecord(input)) return undefined
  for (const key of LEGACY_EXTERNAL_TOOL_KEYS) {
    if (key in input && input[key] !== undefined) {
      const parsed = LegacyExternalToolSchema.safeParse(input[key])
      if (parsed.success) {
        const { content, kind, ...rest } = parsed.data
        const normalizedKind = normalizeAcpToolKind(kind)
        return {
          envelopeKey: key,
          state: {
            ...rest,
            ...(normalizedKind && { kind: normalizedKind }),
            ...(content && { content: content as AcpToolCallContent[] })
          }
        }
      }
    }
  }
  if (name === 'ACP: Terminal' && typeof input.command === 'string') {
    const { command, args, cwd, env } = input
    return {
      state: {
        title: name.slice(5),
        kind: 'execute',
        rawInput: {
          command,
          args,
          cwd,
          env: Array.isArray(env)
            ? env.flatMap((entry) => (isPlainRecord(entry) && typeof entry.name === 'string' ? [entry.name] : []))
            : undefined
        }
      }
    }
  }
  return undefined
}

function inferToolStatusFromPartState(state: string | undefined): AcpToolCallState['status'] {
  switch (state) {
    case 'output-available':
      return 'completed'
    case 'output-error':
    case 'output-denied':
      return 'failed'
    case 'input-streaming':
    case 'input-available':
      return 'in_progress'
    case 'approval-requested':
    case 'approval-responded':
      return 'pending'
    default:
      return undefined
  }
}

function resolveExistingCanonicalTool(part: Record<string, unknown>): CanonicalToolCall | undefined {
  const callMeta = isPlainRecord(part.callProviderMetadata) ? part.callProviderMetadata : undefined
  const cherryMeta = callMeta && isPlainRecord(callMeta.cherry) ? callMeta.cherry : undefined
  const parsed = CanonicalToolCallSchema.safeParse(cherryMeta?.canonicalTool)
  return parsed.success ? parsed.data : undefined
}

function buildCursorResult(state: string | undefined, output: unknown): CursorToolCall['result'] | undefined {
  if (state === 'output-error') {
    return { status: 'error', error: typeof output === 'string' ? output : JSON.stringify(output ?? 'Error') }
  }
  if (state === 'output-available' || output !== undefined) {
    return { status: 'success', value: (output ?? {}) as never }
  }
  return undefined
}

function inferCursorCanonicalTool(
  toolName: string,
  input: unknown,
  output: unknown,
  state: string | undefined,
  explicitCursorTransport: boolean
): CanonicalToolCall | undefined {
  if (!isPlainRecord(input)) return undefined
  const result = buildCursorResult(state, output)
  const makeCall = (type: CursorToolCall['type']) =>
    ({ type, args: input, ...(result && { result }) }) as CursorToolCall

  switch (toolName) {
    case 'UpdateTodos':
      return Array.isArray(input.todos) &&
        input.todos.every((item) => isPlainRecord(item) && typeof item.content === 'string')
        ? projectCursorToolCall(makeCall('updateTodos'))
        : undefined
    case 'CreatePlan':
      return typeof input.plan === 'string' ? projectCursorToolCall(makeCall('createPlan')) : undefined
    case 'Ls':
      return typeof input.path === 'string' || explicitCursorTransport
        ? projectCursorToolCall(makeCall('ls'))
        : undefined
    case 'ReadLints':
      return Array.isArray(input.paths) && input.paths.every((p) => typeof p === 'string')
        ? projectCursorToolCall(makeCall('readLints'))
        : undefined
    case 'SemSearch':
      return typeof input.query === 'string' ? projectCursorToolCall(makeCall('semSearch')) : undefined
    case 'Shell':
      return typeof input.command === 'string' ? projectCursorToolCall(makeCall('shell')) : undefined
    case 'Delete':
      return typeof input.path === 'string' || explicitCursorTransport
        ? projectCursorToolCall(makeCall('delete'))
        : undefined
    case 'GenerateImage':
      return explicitCursorTransport || typeof input.description === 'string' || typeof input.filePath === 'string'
        ? projectCursorToolCall(makeCall('generateImage'))
        : undefined
    case 'RecordScreen':
      return typeof input.mode === 'string' ? projectCursorToolCall(makeCall('recordScreen')) : undefined
    case 'ComputerUse':
      return explicitCursorTransport || typeof input.description === 'string'
        ? projectCursorToolCall(makeCall('computerUse'))
        : undefined
    case 'Write':
      return explicitCursorTransport || typeof input.fileText === 'string'
        ? projectCursorToolCall(makeCall('write'))
        : undefined
    case 'Glob':
      return explicitCursorTransport ||
        typeof input.globPattern === 'string' ||
        typeof input.targetDirectory === 'string'
        ? projectCursorToolCall(makeCall('glob'))
        : undefined
    case 'Read':
      return explicitCursorTransport || (typeof input.path === 'string' && !('file_path' in input))
        ? projectCursorToolCall(makeCall('read'))
        : undefined
    case 'Edit':
      return explicitCursorTransport || (typeof input.path === 'string' && !('file_path' in input))
        ? projectCursorToolCall(makeCall('edit'))
        : undefined
    case 'Grep':
      return explicitCursorTransport ? projectCursorToolCall(makeCall('grep')) : undefined
    case 'Task':
      return explicitCursorTransport ? projectCursorToolCall(makeCall('task')) : undefined
    default:
      return undefined
  }
}

function inferCanonicalTool(
  toolCallId: string,
  toolName: string,
  state: string | undefined,
  input: unknown,
  output: unknown,
  callProviderMetadata: unknown
): CanonicalToolCall | undefined {
  if (toolName === 'knowledge_search' || toolName === 'builtin_knowledge_search') {
    const query = isPlainRecord(input) ? nonEmptyString(input.query) : undefined
    return {
      kind: 'custom',
      customType: 'cherry:kb_search',
      payload: { toolName, input },
      ...(output !== undefined && { output }),
      fallback: {
        kind: 'generic',
        name: toolName,
        title: query ?? 'Knowledge Search',
        category: 'search',
        ...(input !== undefined && { args: input }),
        ...(output !== undefined && { output })
      }
    }
  }

  const meta = isPlainRecord(callProviderMetadata) ? callProviderMetadata : undefined
  const cherry = meta && isPlainRecord(meta.cherry) ? meta.cherry : undefined
  const transport = typeof cherry?.transport === 'string' ? cherry.transport : undefined

  if (transport === 'pi-agent' || transport === 'dsh-agent' || (meta && 'pi' in meta)) {
    if (!toolName.startsWith('mcp__')) {
      const piProjected = projectPiToolCall(toolName, input, output)
      if (piProjected.kind !== 'generic') return piProjected
      return projectBuiltinToolCall(toolName, input, output) ?? piProjected
    }
    return projectBuiltinToolCall(toolName, input, output) ?? projectPiToolCall(toolName, input, output)
  }

  const builtin = projectBuiltinToolCall(toolName, input, output)
  if (builtin) return builtin

  const codex = projectCodexToolCall(toolCallId, toolName, input, {
    output,
    failed: state === 'output-error',
    complete: state === 'output-available'
  })
  if (codex) return codex

  const cursor = inferCursorCanonicalTool(toolName, input, output, state, transport === 'cursor')
  if (cursor) return cursor

  if (transport === 'claude-agent' || (meta && 'anthropic' in meta) || (meta && 'claude-code' in meta)) {
    return projectClaudeToolCall(toolName, input, output)
  }

  const projectedClaude = projectClaudeToolCall(toolName, input, output)
  if (projectedClaude.kind !== 'generic') {
    return projectedClaude
  }
  return undefined
}

function withCherryCallMeta(
  part: Record<string, unknown>,
  patch: { canonicalTool?: CanonicalToolCall; approval?: ToolApprovalPrompt }
): Record<string, unknown> {
  const existingCallMeta = isPlainRecord(part.callProviderMetadata) ? part.callProviderMetadata : undefined
  const existingCherry =
    existingCallMeta && isPlainRecord(existingCallMeta.cherry) ? existingCallMeta.cherry : undefined
  return {
    ...part,
    callProviderMetadata: {
      ...existingCallMeta,
      cherry: {
        ...existingCherry,
        ...(patch.canonicalTool && { canonicalTool: patch.canonicalTool }),
        ...(patch.approval && { approval: patch.approval })
      }
    }
  }
}

function normalizeLegacyExternalContentPart<P>(record: Record<string, unknown>, original: P): P {
  if (!isPlainRecord(record.data)) return original
  const data = record.data
  const parentToolCallId = nonEmptyString(data.parentToolCallId)
  const messageId = nonEmptyString(data.messageId)
  const providerMetadata: SharedV3ProviderMetadata | undefined =
    parentToolCallId || messageId
      ? {
          ...(parentToolCallId && { cherry: { parentToolCallId } }),
          ...(messageId && { acp: { messageId } })
        }
      : undefined
  const reasoning = data.reasoning === true || data.kind === 'reasoning'
  const block =
    'content' in data ? data.content : typeof data.text === 'string' ? { type: 'text', text: data.text } : undefined
  return (projectContentBlockToStandardPart(block, { reasoning, providerMetadata }) ?? original) as unknown as P
}

function normalizeLegacySessionMessageParts<P extends { type: string }>(
  record: Record<string, unknown>,
  original: P
): P[] {
  if (!isPlainRecord(record.data)) return [original]
  const data = record.data
  const parentToolCallId = nonEmptyString(data.parentToolCallId)
  const messageId = nonEmptyString(data.messageId) ?? nonEmptyString(record.id) ?? 'legacy-session-message'
  const senderSessionId =
    nonEmptyString(data.senderSessionId) ?? (data.role === 'user' ? undefined : nonEmptyString(data.sessionId))
  const senderTitle = nonEmptyString(data.senderTitle)
  const recipientSessionId = nonEmptyString(data.recipientSessionId)
  const recipientTitle = nonEmptyString(data.recipientTitle)
  const subagentMessage: CherrySubagentMessageMeta = {
    messageId,
    ...(senderSessionId && { senderSessionId }),
    ...(senderTitle && { senderTitle }),
    ...(recipientSessionId && { recipientSessionId }),
    ...(recipientTitle && { recipientTitle })
  }
  const providerMetadata = {
    cherry: {
      ...(parentToolCallId && { parentToolCallId }),
      subagentMessage
    }
  } as unknown as SharedV3ProviderMetadata
  const blocks = Array.isArray(data.content)
    ? data.content
    : typeof data.text === 'string'
      ? [{ type: 'text', text: data.text }]
      : []
  const projected = projectContentBlocksToStandardParts(blocks, { providerMetadata })
  return projected.length > 0 ? (projected as unknown as P[]) : [original]
}

function normalizeDynamicOrLegacyToolPart<P extends { type: string }>(part: P): P {
  const record = part as unknown as Record<string, unknown>
  const partType = typeof record.type === 'string' ? record.type : ''
  const isTool = partType === 'dynamic-tool' || partType.startsWith('tool-')
  if (!isTool) return part

  const rawToolName =
    typeof record.toolName === 'string' ? record.toolName : partType.startsWith('tool-') ? partType.slice(5) : ''
  const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : 'tool'
  const state = typeof record.state === 'string' ? record.state : undefined
  const output = 'output' in record ? record.output : undefined
  const safeOutput = isDeferredToolOutput(output) || isPersistedToolOutput(output) ? undefined : output

  // 1. Strip legacy localPermissionOptions from input into callProviderMetadata.cherry.approval
  let nextInput = record.input
  let extractedApproval: ToolApprovalPrompt | undefined
  if (isPlainRecord(nextInput) && 'localPermissionOptions' in nextInput) {
    const parsedApproval = LegacyApprovalOptionsSchema.safeParse(nextInput)
    if (parsedApproval.success) {
      extractedApproval = { options: parsedApproval.data.localPermissionOptions }
    }
    const restInput = { ...nextInput }
    delete restInput.localPermissionOptions
    nextInput = restInput
  }

  // 2. Unwrap historical `externalTool` (PR #26669) and `localAcpTool` (v2.2.5–v2.2.6) / `ACP: ...` envelopes
  let nextToolName = rawToolName
  let legacyCanonical: CanonicalToolCall | undefined
  const legacyExternal = readLegacyExternalToolState(rawToolName, nextInput)
  if (legacyExternal) {
    const { state: legacyAcp, envelopeKey } = legacyExternal
    const status = legacyAcp.status ?? inferToolStatusFromPartState(state)
    const acpWithStatus: AcpToolCallState = { ...legacyAcp, ...(status && { status }) }
    const effectiveOutput =
      safeOutput ?? (legacyAcp.resultField === 'content' ? legacyAcp.content : legacyAcp.rawOutput)
    const projectedLegacy = projectAcpToolCall(acpWithStatus, effectiveOutput)
    legacyCanonical = output !== undefined ? stripCanonicalToolOutput(projectedLegacy) : projectedLegacy

    if (legacyCanonical.kind === 'ask_user_question') {
      nextToolName = 'AskUserQuestion'
      nextInput = {
        questions: legacyCanonical.questions,
        ...(legacyCanonical.answers && { answers: legacyCanonical.answers })
      }
    } else {
      if (nextToolName.startsWith('ACP: ')) {
        nextToolName = nextToolName.slice(5).trim() || legacyAcp.name?.trim() || 'Tool'
      }
      if (envelopeKey && isPlainRecord(nextInput) && envelopeKey in nextInput) {
        const rest = { ...nextInput }
        delete rest[envelopeKey]
        const unwrappedRaw = isPlainRecord(legacyAcp.rawInput) ? { ...legacyAcp.rawInput, ...rest } : legacyAcp.rawInput
        nextInput = unwrappedRaw ?? (Object.keys(rest).length > 0 ? rest : {})
      }
    }
  } else if (nextToolName.startsWith('ACP: ')) {
    nextToolName = nextToolName.slice(5).trim() || 'Tool'
  }

  if (
    !legacyCanonical &&
    rawToolName === 'ACP: Write' &&
    isPlainRecord(nextInput) &&
    typeof nextInput.path === 'string' &&
    typeof nextInput.content === 'string'
  ) {
    legacyCanonical = {
      kind: 'write',
      rawName: 'Write',
      title: 'Write',
      filePath: nextInput.path,
      content: nextInput.content
    }
  }

  // 3. Resolve or infer canonicalTool when not yet attached
  const existingCanonical = resolveExistingCanonicalTool(record)
  const inferredCanonical =
    existingCanonical || legacyCanonical
      ? undefined
      : inferCanonicalTool(toolCallId, nextToolName, state, nextInput, safeOutput, record.callProviderMetadata)
  const canonicalTool =
    existingCanonical ??
    legacyCanonical ??
    (inferredCanonical && output !== undefined ? stripCanonicalToolOutput(inferredCanonical) : inferredCanonical)

  const changedName = record.type === 'dynamic-tool' && nextToolName !== rawToolName
  const changedInput = nextInput !== record.input
  const needsMetaPatch = Boolean((canonicalTool && !existingCanonical) || extractedApproval)

  if (!changedName && !changedInput && !needsMetaPatch) {
    return part
  }

  let next: Record<string, unknown> = {
    ...record,
    ...(changedName && { toolName: nextToolName }),
    ...(changedInput && { input: nextInput })
  }
  if (needsMetaPatch) {
    next = withCherryCallMeta(next, {
      ...(canonicalTool && !existingCanonical && { canonicalTool }),
      ...(extractedApproval && { approval: extractedApproval })
    })
  }
  return next as unknown as P
}

/**
 * Single persistence read-boundary normalizer.
 * Converts historical SQLite payloads (`data-external-content`, `data-agent-session-message`,
 * `input.externalTool` from PR #26669, plus `data-acp-content`, `data-acp-session-message`,
 * `input.localAcpTool`, `localPermissionOptions`, `ACP: ...`, `knowledge_search`,
 * `builtin_*`, and pre-canonical tool parts) into standard parts.
 */
export function normalizeStoredMessagePart<P extends { type: string }>(part: P): P {
  if (!part || typeof part !== 'object') return part
  const record = part as unknown as Record<string, unknown>

  if (record.type === 'data-external-content' || record.type === 'data-acp-content') {
    return normalizeLegacyExternalContentPart(record, part)
  }
  if (record.type === 'data-agent-session-message' || record.type === 'data-acp-session-message') {
    return normalizeLegacySessionMessageParts(record, part)[0]
  }
  return normalizeDynamicOrLegacyToolPart(part)
}

export function normalizeStoredMessagePartsWithIds(
  parts: readonly CherryMessagePart[],
  partIds?: readonly string[],
  partPositions?: readonly (number | null)[]
): {
  parts: CherryMessagePart[]
  partIds?: string[]
  partPositions?: (number | null)[]
} {
  let changed = false
  const nextParts: CherryMessagePart[] = []
  const nextPartIds: string[] | undefined = partIds ? [] : undefined
  const nextPartPositions: (number | null)[] | undefined = partPositions ? [] : undefined

  parts.forEach((part, index) => {
    const partId = partIds?.[index]
    const partPos = partPositions?.[index]
    const record = part && typeof part === 'object' ? (part as unknown as Record<string, unknown>) : undefined
    const expanded =
      record && (record.type === 'data-agent-session-message' || record.type === 'data-acp-session-message')
        ? normalizeLegacySessionMessageParts(record, part)
        : [normalizeStoredMessagePart(part)]

    if (expanded.length !== 1 || expanded[0] !== part) {
      changed = true
    }

    expanded.forEach((entry, blockIndex) => {
      nextParts.push(entry)
      if (nextPartIds && partId !== undefined) {
        nextPartIds.push(blockIndex === 0 ? partId : `${partId}#${blockIndex}`)
      }
      if (nextPartPositions && partPos !== undefined) {
        nextPartPositions.push(partPos)
      }
    })
  })

  if (!changed) {
    return {
      parts: parts as CherryMessagePart[],
      partIds: partIds as string[] | undefined,
      partPositions: partPositions as (number | null)[] | undefined
    }
  }
  return {
    parts: nextParts,
    ...(nextPartIds && { partIds: nextPartIds }),
    ...(nextPartPositions && { partPositions: nextPartPositions })
  }
}

export function normalizeStoredMessageParts(parts: readonly CherryMessagePart[]): CherryMessagePart[] {
  return normalizeStoredMessagePartsWithIds(parts).parts
}

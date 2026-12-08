import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import * as z from 'zod'

import {
  type AcpToolCallContent,
  type AcpToolCallState,
  projectAcpToolCall
} from '@cherrystudio/agent-runtime-acp/tools'
import { projectClaudeToolCall } from '@cherrystudio/agent-runtime-claude-code/tools'
import { projectCodexToolCall } from '@cherrystudio/agent-runtime-codex/tools'
import { projectPiToolCall } from '@cherrystudio/agent-runtime-pi-durable/tools'
import {
  CanonicalToolCallSchema,
  type CanonicalToolCall,
  ToolApprovalOptionSchema,
  type ToolApprovalPrompt
} from '@cherrystudio/agent-runtime/tools'
import { projectBuiltinToolCall } from '@shared/ai/builtinToolAdapter'
import { projectContentBlocksToStandardParts, projectContentBlockToStandardPart } from '@shared/ai/contentBlocks'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { CherrySubagentMessageMeta } from '@shared/data/types/uiParts'
import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

// Historical SQLite persistence compatibility for `localAcpTool` rows shipped in v2.2.5–v2.2.6.
const LegacyLocalAcpToolSchema = z.object({
  turnEnded: z.boolean().optional(),
  title: z.string(),
  name: z.string().optional(),
  kind: z
    .enum(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])
    .optional(),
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

function readLegacyAcpToolState(name: string | undefined, input: unknown): LegacyAcpToolState | undefined {
  if (!isPlainRecord(input)) return undefined
  if ('localAcpTool' in input && input.localAcpTool !== undefined) {
    const parsed = LegacyLocalAcpToolSchema.safeParse(input.localAcpTool)
    if (parsed.success) {
      const { content, kind, ...rest } = parsed.data
      return {
        ...rest,
        ...(kind && { kind }),
        ...(content && { content: content as AcpToolCallContent[] })
      }
    }
  }
  if (name === 'ACP: Terminal' && typeof input.command === 'string') {
    const { command, args, cwd, env } = input
    return {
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

  const builtin = projectBuiltinToolCall(toolName, input, output)
  if (builtin) return builtin

  const meta = isPlainRecord(callProviderMetadata) ? callProviderMetadata : undefined
  const cherry = meta && isPlainRecord(meta.cherry) ? meta.cherry : undefined
  const transport = typeof cherry?.transport === 'string' ? cherry.transport : undefined

  if (transport === 'pi-agent' || transport === 'dsh-agent' || (meta && 'pi' in meta)) {
    return projectPiToolCall(toolName, input, output)
  }

  const codex = projectCodexToolCall(toolCallId, toolName, input, {
    output,
    failed: state === 'output-error',
    complete: state === 'output-available'
  })
  if (codex) return codex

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

function omitOutput<T extends object>(value: T): T {
  if (!('output' in value)) return value
  const copy = { ...value }
  delete (copy as { output?: unknown }).output
  return copy
}

function stripRedundantCanonicalOutput(canonical: CanonicalToolCall): CanonicalToolCall {
  const withoutOutput = omitOutput(canonical)
  if (withoutOutput.kind === 'custom' && withoutOutput.fallback) {
    return { ...withoutOutput, fallback: omitOutput(withoutOutput.fallback) }
  }
  return withoutOutput
}

function normalizeLegacyAcpContentPart<P>(record: Record<string, unknown>, original: P): P {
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

function normalizeLegacyAcpSessionMessagePart<P>(record: Record<string, unknown>, original: P): P {
  if (!isPlainRecord(record.data)) return original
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
  return (projected[0] ?? original) as unknown as P
}

/**
 * Single persistence read-boundary normalizer.
 * Converts historical SQLite payloads (`data-acp-content`, `data-acp-session-message` and
 * `input.localAcpTool` shipped in v2.2.5–v2.2.6, plus `localPermissionOptions`, `ACP: ...`,
 * `knowledge_search`, `builtin_*`, and pre-canonical tool parts) into standard parts.
 */
export function normalizeStoredMessagePart<P extends { type: string }>(part: P): P {
  if (!part || typeof part !== 'object') return part
  const record = part as unknown as Record<string, unknown>

  if (record.type === 'data-acp-content') {
    return normalizeLegacyAcpContentPart(record, part)
  }
  if (record.type === 'data-acp-session-message') {
    return normalizeLegacyAcpSessionMessagePart(record, part)
  }

  const partType = typeof record.type === 'string' ? record.type : ''
  const isTool = partType === 'dynamic-tool' || partType.startsWith('tool-')
  if (!isTool) return part

  const rawToolName =
    typeof record.toolName === 'string' ? record.toolName : partType.startsWith('tool-') ? partType.slice(5) : ''
  const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : 'tool'
  const state = typeof record.state === 'string' ? record.state : undefined
  const output = 'output' in record ? record.output : undefined
  const safeOutput = isDeferredToolOutput(output) ? undefined : output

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

  // 2. Unwrap historical v2.2.5–v2.2.6 `localAcpTool` / `ACP: ...` envelopes
  let nextToolName = rawToolName
  let legacyCanonical: CanonicalToolCall | undefined
  const legacyAcp = readLegacyAcpToolState(rawToolName, nextInput)
  if (legacyAcp) {
    const status = legacyAcp.status ?? inferToolStatusFromPartState(state)
    const acpWithStatus: AcpToolCallState = { ...legacyAcp, ...(status && { status }) }
    const effectiveOutput =
      safeOutput ?? (legacyAcp.resultField === 'content' ? legacyAcp.content : legacyAcp.rawOutput)
    const projectedLegacy = projectAcpToolCall(acpWithStatus, effectiveOutput)
    legacyCanonical = output !== undefined ? stripRedundantCanonicalOutput(projectedLegacy) : projectedLegacy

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
      if (isPlainRecord(nextInput) && 'localAcpTool' in nextInput) {
        const rest = { ...nextInput }
        delete rest.localAcpTool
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
    (inferredCanonical && output !== undefined ? stripRedundantCanonicalOutput(inferredCanonical) : inferredCanonical)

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

export function normalizeStoredMessageParts(parts: readonly CherryMessagePart[]): CherryMessagePart[] {
  let changed = false
  const next = parts.map((part) => {
    const normalized = normalizeStoredMessagePart(part)
    if (normalized !== part) changed = true
    return normalized
  })
  return changed ? next : (parts as CherryMessagePart[])
}

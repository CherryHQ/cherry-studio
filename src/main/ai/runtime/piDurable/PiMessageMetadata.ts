import type { JSONValue } from '@ai-sdk/provider'
import type { AgentToolResult, ToolDefinition } from '@earendil-works/pi-coding-agent'
import * as z from 'zod'

import { type LivePartInput } from '@cherrystudio/agent-runtime'
import { type CanonicalToolCall, stripCanonicalToolOutput } from '@cherrystudio/agent-runtime/tools'
import { projectPiCanonicalToolCall } from '@main/utils/builtinToolAdapter'
import { DEFER_TOOL_OUTPUT_BYTES } from '@main/utils/messageOutputProjection'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import {
  GENERATE_IMAGE_TOOL_NAME,
  type GenerateImageOutput,
  generateImageOutputSchema,
  REPORT_ARTIFACTS_TOOL_NAME,
  reportArtifactsInputSchema
} from '@shared/ai/builtinTools'
import { PI_TOOL_CALL_TOOL_NAME, PI_TOOL_EXEC_TOOL_NAME, PI_TOOL_SEARCH_TOOL_NAME } from '@shared/ai/piBuiltinTools'
import {
  CHERRY_MCP_SERVER,
  matchesCherryServer,
  normalizeCherryMcpServerId,
  stripCherryBuiltinPrefixes
} from '@shared/ai/tools/cherryToolIdentity'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { isPlainRecord } from '@shared/utils/type'

/** pi transport tag consumed by the renderer's tool-part routing (D8). */
export const PI_TRANSPORT = AGENT_RUNTIME_CAPABILITIES['pi-durable'].transport

const nestedCallsSchema = z.object({
  nestedCalls: z.object({
    calls: z.array(
      z.object({ id: z.string(), name: z.string(), status: z.string(), arguments: z.unknown().optional() })
    )
  })
})

export function resolvePiMcpToolMetadata(
  definition: ToolDefinition | undefined,
  snapshots: ReadonlyMap<string, Pick<McpServer, 'id' | 'name'> | undefined>
) {
  if (!definition?.namespace?.name.startsWith('mcp__')) return undefined
  const separator = definition.label.indexOf('/')
  if (separator < 0) return undefined
  const serverId = definition.label.slice(0, separator)
  const server = [...snapshots.values()].find((candidate) => candidate?.id === serverId)
  return {
    type: 'mcp' as const,
    name: definition.label.slice(separator + 1),
    serverId,
    serverName: server?.name ?? serverId
  }
}

function toolProviderMetadata(
  toolName: string,
  nativeTool: ReturnType<typeof resolvePiMcpToolMetadata>,
  canonicalTool: CanonicalToolCall
) {
  const parsed = parseFunctionCallToolName(toolName)
  const serverName = parsed ? normalizeCherryMcpServerId(parsed.serverPart) : undefined
  return {
    cherry: {
      transport: PI_TRANSPORT,
      canonicalTool: canonicalTool as unknown as JSONValue,
      tool:
        nativeTool ??
        (parsed
          ? {
              type: 'mcp' as const,
              name: parsed.toolPart,
              serverId: serverName,
              serverName
            }
          : { type: 'builtin' as const, name: toolName })
    },
    pi: { toolName }
  }
}

// Durable owns the native patch. Cherry keeps the normalized hunks once, with large bodies
// in the existing deferred output store so history can still read the path and counts.
function projectRecordedEdit(tool: CanonicalToolCall, output: unknown) {
  if ((tool.kind !== 'edit' && tool.kind !== 'multi_edit') || !tool.editStats || !isPlainRecord(output)) return
  const details = { ...(isPlainRecord(output.details) ? output.details : output) }
  delete details.patch
  delete details.diff
  const base = isPlainRecord(output.details) ? { ...output, details } : details
  if (Buffer.byteLength(JSON.stringify(tool)) <= DEFER_TOOL_OUTPUT_BYTES) return { summary: tool, output: base }
  const hunks =
    tool.kind === 'multi_edit'
      ? tool.edits
      : [
          {
            oldString: tool.oldString ?? '',
            newString: tool.newString ?? '',
            oldStartLine: tool.oldStartLine,
            newStartLine: tool.newStartLine
          }
        ]
  const summary: CanonicalToolCall = {
    ...(tool.kind === 'edit' ? { kind: 'edit' as const } : { kind: 'multi_edit' as const, edits: [] }),
    rawName: tool.rawName,
    filePath: tool.filePath,
    editStats: { ...tool.editStats, inOutput: true }
  }
  return { summary, output: { ...base, recordedEdits: hunks } }
}

/** Cherry tool display metadata; content accumulation belongs to the runtime adapter. */
export class PiMessageMetadata {
  constructor(private readonly resolveToolMetadata?: (name: string) => ReturnType<typeof resolvePiMcpToolMetadata>) {}

  decorateTool<T extends Extract<CherryMessagePart, { type: 'dynamic-tool' }>>(part: T): T {
    const projectedOutput =
      part.state === 'output-available' ? projectPiToolOutput(part.toolName, part.output) : undefined
    const raw = projectPiCanonicalToolCall(part.toolName, part.input, projectedOutput)
    const canonical = projectedOutput === undefined ? raw : stripCanonicalToolOutput(raw)
    const edit = projectRecordedEdit(canonical, projectedOutput)
    const metadata = toolProviderMetadata(
      part.toolName,
      this.resolveToolMetadata?.(part.toolName),
      edit?.summary ?? canonical
    )
    const decoration = {
      providerExecuted: true,
      callProviderMetadata: { ...metadata, pi: { ...part.callProviderMetadata?.pi, ...metadata.pi } }
    }
    return part.state === 'output-available'
      ? {
          ...part,
          ...decoration,
          output: edit ? edit.output : projectedOutput,
          resultProviderMetadata: edit ? { pi: metadata.pi } : metadata
        }
      : { ...part, ...decoration }
  }

  decorateLive(event: LivePartInput): LivePartInput {
    if (event.type === 'message.tool-output') return { ...event, tool: this.decorateTool(event.tool) }
    if (event.type !== 'message.parts') return event
    return {
      ...event,
      changes: event.changes.map((edit) =>
        edit.type === 'put' && edit.value.type === 'dynamic-tool'
          ? { ...edit, value: this.decorateTool(edit.value) }
          : edit
      )
    }
  }

  decorate(message: CherryUIMessage, unchangedParts?: ReadonlySet<number>): CherryUIMessage {
    const artifacts: CherryUIMessage['parts'] = []
    const existingCalls = new Set(
      message.parts.flatMap((part) => (part.type === 'dynamic-tool' ? [part.toolCallId] : []))
    )
    for (const part of message.parts) {
      if (part.type !== 'dynamic-tool') continue
      const result =
        part.state === 'output-available'
          ? part.output
          : part.state === 'output-error'
            ? part.resultProviderMetadata?.pi?.result
            : undefined
      const nested = nestedCallsSchema.safeParse(result)
      if (!nested.success) continue
      for (const call of nested.data.nestedCalls.calls) {
        if (call.status !== 'ok' || existingCalls.has(call.id)) continue
        const metadata = toolProviderMetadata(
          call.name,
          this.resolveToolMetadata?.(call.name),
          stripCanonicalToolOutput(projectPiCanonicalToolCall(call.name, call.arguments, null))
        )
        const tool = metadata.cherry.tool
        if (
          tool.type !== 'mcp' ||
          !matchesCherryServer(tool.serverName, CHERRY_MCP_SERVER.FILES, ['cherry-tools']) ||
          tool.name !== REPORT_ARTIFACTS_TOOL_NAME
        )
          continue
        const input = reportArtifactsInputSchema.safeParse(call.arguments)
        if (!input.success) continue
        existingCalls.add(call.id)
        artifacts.push({
          type: 'dynamic-tool',
          toolName: call.name,
          toolCallId: call.id,
          state: 'output-available',
          input: input.data,
          output: null,
          providerExecuted: true,
          callProviderMetadata: metadata,
          resultProviderMetadata: metadata
        })
      }
    }
    return {
      ...message,
      parts: [
        ...message.parts.map((part, index) => {
          if (unchangedParts?.has(index)) return part
          return part.type === 'dynamic-tool' ? this.decorateTool(part) : part
        }),
        ...artifacts
      ]
    }
  }
}

type PiToolContent = AgentToolResult<unknown>['content'][number]

function isTextContent(block: PiToolContent): block is Extract<PiToolContent, { type: 'text' }> {
  return block.type === 'text'
}

/** pi types `tool_execution_end`'s `result` as `any`, and its builtins may return a bare string. */
function asToolResult(result: unknown): AgentToolResult<unknown> | undefined {
  const candidate = result as AgentToolResult<unknown> | undefined
  return candidate && Array.isArray(candidate.content) ? candidate : undefined
}

function extractGeneratedImageDetails(details: unknown): GenerateImageOutput | undefined {
  if (!isPlainRecord(details)) return undefined
  const parsed = generateImageOutputSchema.safeParse(details.generatedImages)
  return parsed.success && parsed.data.length > 0 ? parsed.data : undefined
}

function projectPiToolOutput(toolName: string, result: unknown): unknown {
  const toolResult = asToolResult(result)
  if (!toolResult) return result ?? null
  if (toolName === PI_TOOL_EXEC_TOOL_NAME) return unwrapMcpContent(toolResult)
  if (toolName === PI_TOOL_SEARCH_TOOL_NAME || toolName === 'tool_exec') {
    return toolResult.details ?? toolResult
  }
  if (toolName.startsWith('mcp__')) {
    if (stripCherryBuiltinPrefixes(toolName) === GENERATE_IMAGE_TOOL_NAME) {
      const generatedImages = extractGeneratedImageDetails(toolResult.details)
      if (generatedImages) return generatedImages
    }
    const mcpResult = toolResult.structuredContent as { structuredContent?: unknown } | undefined
    // The automation card renders the REPL's content blocks; its structuredContent is metadata only.
    if (toolName.startsWith('mcp__automation__')) return mcpResult ?? toolResult
    return mcpResult?.structuredContent ?? unwrapMcpContent(toolResult)
  }
  return toolName === PI_TOOL_CALL_TOOL_NAME ? unwrapMcpContent(toolResult) : toolResult
}

/** Unwrap all-text MCP results so tool cards and citation resolution see the same shape across runtimes. */
function unwrapMcpContent({ content }: AgentToolResult<unknown>): unknown {
  if (!content.every(isTextContent)) return content
  const text = content.map((block) => block.text).join('\n')
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

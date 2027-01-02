import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3GenerateResult,
  LanguageModelV3Message,
  LanguageModelV3ToolCall,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3StreamPart,
  LanguageModelV3FinishReason
} from '@ai-sdk/provider'
import { generateId } from '@ai-sdk/provider-utils'

import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'

function toToolResult(output: LanguageModelV3ToolResultOutput): unknown {
  switch (output.type) {
    case 'text':
    case 'json':
      return output.value
    case 'error-text':
    case 'error-json':
      return { error: output.value }
    case 'execution-denied':
      return { error: `The user denied this tool call${output.reason ? `: ${output.reason}` : ''}` }
    case 'content':
      return output.value.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n')
  }
}

export function messageText(message: LanguageModelV3Message) {
  if (message.role === 'system') return message.content
  return message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
}

export function toolDefinition({ name, description, inputSchema }: LanguageModelV3FunctionTool) {
  return { name, description, parameters: inputSchema }
}

export function toolCall(toolName: string, input: unknown, toolCallId = generateId()): LanguageModelV3ToolCall {
  return { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input ?? {}) }
}

export function thinking(input: LanguageModelV3CallOptions) {
  const effort = input.providerOptions?.[LOCAL_LLM_PROVIDER_ID]?.reasoningEffort
  return effort !== undefined && effort !== 'none'
}

export function samplingOverrides(input: LanguageModelV3CallOptions) {
  const { temperature, topP, topK, presencePenalty } = input
  return {
    ...(temperature !== undefined && { temperature }),
    ...(topP !== undefined && { topP }),
    ...(topK !== undefined && { topK }),
    ...(presencePenalty !== undefined && { presencePenalty })
  }
}

// Native callbacks supply fragments. Stream SDK parts immediately or collect ordered content for doGenerate.
export function generationOutput(stream: boolean, emit: (part: LanguageModelV3StreamPart) => void) {
  const content: LanguageModelV3GenerateResult['content'] = []
  let open: { type: 'text' | 'reasoning'; id: string } | undefined
  let next = 0
  function close() {
    if (open) emit({ type: open.type === 'text' ? 'text-end' : 'reasoning-end', id: open.id })
    open = undefined
  }
  return {
    delta(type: 'text' | 'reasoning', delta: string) {
      if (!delta) return
      if (!stream) {
        const last = content.at(-1)
        if (last?.type === type) last.text += delta
        else content.push({ type, text: delta })
        return
      }
      if (open?.type !== type) {
        close()
        open = { type, id: String(next++) }
        emit({ type: type === 'text' ? 'text-start' : 'reasoning-start', id: open.id })
      }
      emit({ type: type === 'text' ? 'text-delta' : 'reasoning-delta', id: open.id, delta })
    },
    finish(
      unified: LanguageModelV3FinishReason['unified'],
      inputTokens: number,
      outputTokens: number,
      calls: LanguageModelV3ToolCall[] = []
    ): LanguageModelV3GenerateResult {
      close()
      const finishReason = { unified, raw: undefined }
      const usage = {
        inputTokens: { total: inputTokens, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: outputTokens, text: undefined, reasoning: undefined }
      }
      if (stream) {
        for (const call of calls) emit(call)
        emit({ type: 'finish', finishReason, usage })
      } else content.push(...calls)
      return { content, finishReason, usage, warnings: [] }
    }
  }
}

export function toolResults(prompt: LanguageModelV3CallOptions['prompt']) {
  const results = new Map<string, unknown>()
  for (const message of prompt) {
    if (message.role !== 'tool') continue
    for (const part of message.content)
      if (part.type === 'tool-result') results.set(part.toolCallId, toToolResult(part.output))
  }
  return results
}

export function toolResultText(output: LanguageModelV3ToolResultOutput) {
  const result = toToolResult(output)
  return typeof result === 'string' ? result : JSON.stringify(result)
}

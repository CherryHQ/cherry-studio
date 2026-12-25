import { createRequire } from 'node:module'
import path from 'node:path'

import type { LanguageModelV3GenerateResult } from '@ai-sdk/provider'
import type * as MlxCore from '@mlx-node/core'
import type { ChatMessage, ChatStreamChunk, Qwen35Model, Qwen3Tokenizer, ToolDefinition } from '@mlx-node/core'

import { LLM_CONTEXT_OVERFLOW, type LlmWorkerGenerateEvent } from '../../capabilities/llm/protocol'
import { generationOutput, samplingOverrides, thinking, toolCall, toolResultText, messageText } from '../sdk'
import { nativeSession } from '../session'
import type { MlxGenerationRequest } from './adapter'

let loaded: { dir: string; context: number; model: Qwen35Model; tokenizer: Qwen3Tokenizer } | undefined

export async function disposeMlx() {
  const previous = loaded
  loaded = undefined
  await previous?.model.dispose()
}

export async function loadMlx(input: MlxGenerationRequest) {
  return load(input.bindingPath, path.dirname(input.modelPath), input.runtime.maxContextSize)
}

async function load(binding: string, dir: string, context: number) {
  if (loaded?.dir === dir && loaded.context === context) return loaded
  await disposeMlx()
  const native = createRequire(binding)(binding) as typeof MlxCore
  const tokenizer = await native.Qwen3Tokenizer.fromPretrained(path.join(dir, 'tokenizer.json'))
  const model = await native.Qwen35Model.load(dir, { maxContextTokens: context })
  loaded = { dir, context, model, tokenizer }
  return loaded
}

function chatMessages(input: MlxGenerationRequest): ChatMessage[] {
  const messages: ChatMessage[] = []
  for (const message of input.prompt) {
    if (message.role === 'tool') {
      for (const part of message.content)
        if (part.type === 'tool-result')
          messages.push({ role: 'tool', toolCallId: part.toolCallId, content: toolResultText(part.output) })
    } else if (message.role === 'assistant') {
      const toolCalls = message.content
        .filter((part) => part.type === 'tool-call')
        .map((call) => ({ id: call.toolCallId, name: call.toolName, arguments: JSON.stringify(call.input) }))
      messages.push({ role: 'assistant', content: messageText(message), ...(toolCalls.length && { toolCalls }) })
    } else if (message.role === 'user' && message.content.some((part) => part.type === 'file')) {
      const images: Uint8Array[] = []
      let content = ''
      for (const part of message.content) {
        if (part.type === 'text') content += part.text
        else if (part.mediaType.startsWith('image/') && typeof part.data === 'string')
          images.push(Buffer.from(part.data, 'base64'))
        else throw new Error('This MLX model only supports text and inline images')
      }
      messages.push({ role: 'user', content, images })
    } else messages.push({ role: message.role, content: messageText(message) })
  }
  return messages
}

export async function generateMlx(
  input: MlxGenerationRequest,
  signal: AbortSignal,
  emit: (event: LlmWorkerGenerateEvent) => void
): Promise<LanguageModelV3GenerateResult> {
  const output = generationOutput(input.stream, emit)
  const messages = chatMessages(input)
  const tools: ToolDefinition[] | undefined = input.tools?.map(({ name, description, inputSchema: parameters }) => ({
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties: JSON.stringify(parameters.properties ?? {}),
        required: parameters.required
      }
    }
  }))
  const { model, tokenizer } = await loadMlx(input)
  signal.throwIfAborted()
  const { effectiveWindowTokens: effectiveContextSize } = model.contextLimits()
  const prompt = await tokenizer.applyChatTemplate(messages, true, tools, thinking(input))
  const count = await model.expandedPromptTokenCount(prompt, messages)
  const limit = Math.min(input.maxInputTokens ?? effectiveContextSize, effectiveContextSize - 1)
  if (count > limit) {
    throw Object.assign(new Error(`Prompt contains ${count} tokens and exceeds the input limit of ${limit}`), {
      code: LLM_CONTEXT_OVERFLOW
    })
  }
  signal.throwIfAborted()
  const config = {
    ...input.runtime.sampling,
    ...samplingOverrides(input),
    tools,
    maxNewTokens: input.maxOutputTokens,
    reasoningEffort: thinking(input) ? 'medium' : 'none',
    includeReasoning: thinking(input)
  }
  const completion = Promise.withResolvers<ChatStreamChunk>()
  // Native deltas include tool XML. Only the final chunk contains parsed calls and clean text.
  let sent = 0
  let awaitingFinal = false
  const handle = await model.chatStreamSessionStart(messages, config, (error, chunk) => {
    if (error) return completion.reject(error)
    if (chunk.done) return completion.resolve(chunk)
    if (!chunk.text || signal.aborted) return
    if (chunk.isReasoning) return output.delta('reasoning', chunk.text)
    if (awaitingFinal) return
    const end = tools?.length ? chunk.text.indexOf('<') : -1
    awaitingFinal = end >= 0
    const delta = awaitingFinal ? chunk.text.slice(0, end) : chunk.text
    sent += delta.length
    if (delta) output.delta('text', delta)
  })
  const cancel = () => handle.cancel()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) cancel()
    const final = await completion.promise
    signal.throwIfAborted()
    if (final.text.length > sent) output.delta('text', final.text.slice(sent))
    const toolCalls = final.toolCalls
      ?.filter((call) => call.status === 'ok')
      .map((call) => toolCall(call.name, call.arguments, call.id))
    return output.finish(
      toolCalls?.length
        ? 'tool-calls'
        : final.finishReason === 'length'
          ? 'length'
          : final.finishReason === 'stop'
            ? 'stop'
            : 'other',
      final.promptTokens ?? count,
      final.numTokens ?? 0,
      toolCalls
    )
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export default nativeSession<MlxGenerationRequest>(
  async (input) => {
    const { model } = await loadMlx(input)
    return { engine: input.engine, backend: 'metal', effectiveContextSize: model.contextLimits().effectiveWindowTokens }
  },
  generateMlx,
  disposeMlx
)
